// Private Link reachability for data-plane requests made by deployed workloads. A workload reaches a resource
// over its private endpoint when the workload is integrated with a virtual network that holds an approved
// private endpoint for that resource and sub-resource (group ID), and the endpoint's private DNS zone is linked
// to that network, so the public host name resolves to the private address. Every other caller is public.

const lower = value => typeof value === 'string' ? value.trim().toLowerCase() : '';

// Requests from a workload's dedicated platform listeners carry the calling resource ID under this symbol.
// It is set in-process only and cannot be supplied by a client.
export const networkOrigin = Symbol('globalstack.networkOrigin');

export function tagNetworkOrigin(req, callerResourceId) {
  if (req && callerResourceId) req[networkOrigin] = String(callerResourceId);
  return req;
}

export const networkOriginOf = req => req?.[networkOrigin] ?? null;

// Public DNS suffix of a service host name -> its Private Link DNS zone (Azure documents the zone names).
const zoneOverrides = new Map([['vault.azure.net', 'privatelink.vaultcore.azure.net']]);
export function privateDnsZoneFor(hostname) {
  // Azure Managed Redis names its host <name>.<region>.redis.azure.net; the zone omits the region.
  if (/^[a-z0-9-]+\.[a-z0-9]+\.redis\.azure\.net$/.test(lower(hostname))) return 'privatelink.redis.azure.net';
  const suffix = lower(hostname).split('.').slice(1).join('.');
  return suffix ? zoneOverrides.get(suffix) ?? `privatelink.${suffix}` : null;
}

// The subnet a workload sends its outbound traffic through, or null when it is not integrated with a network.
export function callerSubnetId(store, callerResourceId) {
  const caller = store.resources.get(lower(callerResourceId));
  const type = lower(caller?.type), properties = caller?.properties ?? {};
  if (type === 'microsoft.web/sites') return lower(properties.virtualNetworkSubnetId ?? properties.siteConfig?.virtualNetworkSubnetId) || null;
  if (type === 'microsoft.app/containerapps') {
    const environment = store.resources.get(lower(properties.managedEnvironmentId ?? properties.environmentId));
    return lower(environment?.properties?.vnetConfiguration?.infrastructureSubnetId) || null;
  }
  // A console or job running inside the environment (az containerapp exec, a jump job) sends from its subnet.
  if (type === 'microsoft.app/managedenvironments') return lower(properties.vnetConfiguration?.infrastructureSubnetId) || null;
  if (type === 'microsoft.apimanagement/service' && ['external', 'internal'].includes(lower(properties.virtualNetworkType))) {
    return lower(properties.virtualNetworkConfiguration?.subnetResourceId) || null;
  }
  return null;
}

const vnetOf = subnetId => subnetId?.split('/subnets/')[0] ?? null;

// True when the caller's integration subnet is in the same virtual network as subnetId.
export function sameVirtualNetwork(store, callerResourceId, subnetId) {
  const own = vnetOf(callerSubnetId(store, callerResourceId)), other = vnetOf(lower(subnetId));
  return Boolean(own && other && own === other);
}
const list = value => Array.isArray(value) ? value : [];
const connections = endpoint => [
  ...list(endpoint.properties?.privateLinkServiceConnections).map(item => ({ ...item, automatic: true })),
  ...list(endpoint.properties?.manualPrivateLinkServiceConnections).map(item => ({ ...item, automatic: false })),
];
const approved = connection => lower(connection.properties?.privateLinkServiceConnectionState?.status ?? (connection.automatic ? 'approved' : 'pending')) === 'approved';

/**
 * Decides whether a workload reaches a resource over Private Link.
 * Returns { private: true } or { private: false, reason } with the first missing piece.
 */
export function privateLinkPath(store, { callerResourceId, targetResourceId, groupId, hostname = null }) {
  if (!callerResourceId) return { private: false, reason: 'public-caller' };
  // No management request may come that would end a deletion whose time has passed.
  store.settleHeldProvisioning();
  const subnetId = callerSubnetId(store, callerResourceId), vnetId = vnetOf(subnetId);
  if (!vnetId || !store.resources.get(vnetId)) return { private: false, reason: 'caller-not-integrated' };
  const target = lower(targetResourceId), group = lower(groupId);
  const endpointIds = new Set();
  for (const resource of store.resources.values()) {
    if (lower(resource.type) === 'microsoft.network/privateendpoints'
      && vnetOf(lower(resource.properties?.subnet?.id)) === vnetId
      && connections(resource).some(connection => lower(connection.properties?.privateLinkServiceId) === target
        && list(connection.properties?.groupIds).some(id => lower(id) === group) && approved(connection))) {
      if (!hostname) return { private: true };
      endpointIds.add(lower(resource.id));
    }
  }
  if (!endpointIds.size) return { private: false, reason: 'no-approved-private-endpoint' };
  const zoneName = privateDnsZoneFor(hostname);
  const parent = (id, segment) => id.includes(segment) ? id.split(segment, 1)[0] : null;
  const linkedZones = new Set();
  const configs = [];
  for (const resource of store.resources.values()) {
    const type = lower(resource.type), id = lower(resource.id);
    if (type === 'microsoft.network/privatednszones/virtualnetworklinks' && lower(resource.properties?.virtualNetwork?.id) === vnetId) {
      linkedZones.add(parent(id, '/virtualnetworklinks/'));
    }
    if (type === 'microsoft.network/privateendpoints/privatednszonegroups' && endpointIds.has(parent(id, '/privatednszonegroups/'))) {
      configs.push(list(resource.properties?.privateDnsZoneConfigs));
    }
  }
  const resolves = configs.some(group => group.some(config => {
    const zoneId = lower(config?.properties?.privateDnsZoneId);
    return zoneId.split('/').at(-1) === zoneName && linkedZones.has(zoneId)
      && lower(store.resources.get(zoneId)?.type) === 'microsoft.network/privatednszones';
  }));
  return resolves ? { private: true } : { private: false, reason: 'private-dns-not-linked' };
}

// True when address (dotted IPv4) equals an address or falls inside a CIDR range.
export function ipv4InRange(address, range) {
  const toNumber = value => { const parts = value.split('.').map(Number);
    return parts.length === 4 && parts.every(part => Number.isInteger(part) && part >= 0 && part <= 255) ? parts.reduce((sum, part) => sum * 256 + part, 0) : null; };
  const [base, bits = '32'] = range.split('/'), ip = toNumber(address), start = toNumber(base), prefix = Number(bits);
  if (ip === null || start === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const size = 2 ** (32 - prefix);
  return Math.floor(ip / size) === Math.floor(start / size);
}

// Network decision for a request to a service with publicNetworkAccess and IP rules (Search, and similar ARM shapes).
export function publicEndpointDenied(store, req, { resource, groupId, hostname, ipRules = [] }) {
  const caller = networkOriginOf(req);
  const disabled = lower(resource?.properties?.publicNetworkAccess) === 'disabled';
  if (!disabled && !ipRules.length) return false;
  if (privateLinkPath(store, { callerResourceId: caller, targetResourceId: resource.id, groupId, hostname }).private) return false;
  if (disabled) return true;
  const source = String(req.socket?.remoteAddress ?? '').replace(/^::ffff:/, '');
  return !ipRules.some(rule => ipv4InRange(source, String(rule.value ?? '')));
}
