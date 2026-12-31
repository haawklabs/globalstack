import { createHash } from 'node:crypto';

const lower = value => String(value ?? '').toLowerCase();
const leaf = name => name.split('/').at(-1);
const items = value => (Array.isArray(value) ? value : []);
const parentId = id => lower(id).split('/').slice(0, -2).join('/');
const subnetType = 'Microsoft.Network/virtualNetworks/subnets', endpointType = 'Microsoft.Network/privateEndpoints';
const gatewayType = 'Microsoft.Network/virtualNetworkGateways';
const natType = 'Microsoft.Network/natGateways', addressType = 'Microsoft.Network/publicIPAddresses';
// The list of these is there also when it is empty. For a storage account that is captured.
const alwaysListed = new Set(['Microsoft.Storage/storageAccounts', 'Microsoft.Web/staticSites']);
// A private endpoint connects to a top-level resource, and of the network types here only to an application gateway.
const canBeTarget = type => type?.split('/').length === 2 && (!type.startsWith('Microsoft.Network/') || type.endsWith('/applicationGateways'));

const monitorTargets = new Set(['Microsoft.OperationalInsights/workspaces', 'Microsoft.Insights/components']);

export const ipToInt = ip => ip.split('.').reduce((total, octet) => total * 256 + Number(octet), 0);
export const intToIp = value => [24, 16, 8, 0].map(shift => Math.floor(value / 2 ** shift) % 256).join('.');
export function subnetRange(subnet) {
  const prefix = subnet?.properties?.addressPrefix
    ?? subnet?.properties?.addressPrefixes?.find(value => !String(value).includes(':'));
  const match = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(prefix ?? '');
  if (!match || Number(match[2]) > 29) return null;
  const size = 2 ** (32 - Number(match[2]));
  return { base: Math.floor(ipToInt(match[1]) / size) * size, size, prefix };
}

function group(entries) {
  const groups = new Map();
  for (const [key, value] of entries) groups.has(key) ? groups.get(key).push(value) : groups.set(key, [value]);
  return groups;
}

export function endpointConnections(endpoint) {
  const { privateLinkServiceConnections, manualPrivateLinkServiceConnections } = endpoint.properties ?? {};
  return [...items(privateLinkServiceConnections), ...items(manualPrivateLinkServiceConnections)]
    .filter(connection => typeof connection?.properties?.privateLinkServiceId === 'string')
    .map(connection => [lower(connection.properties.privateLinkServiceId), { endpoint, connection }]);
}

// The shape is the documented one of a storage account. The form of the name is not documented.
function connectionOf(resource, { endpoint, connection }, copy) {
  const id = createHash('sha256').update(`${lower(endpoint.id)}/${lower(connection.name)}`).digest('hex').slice(0, 32);
  const name = `${leaf(resource.name)}.${id}`;
  return {
    id: `${resource.id}/privateEndpointConnections/${name}`,
    name,
    type: `${resource.type}/privateEndpointConnections`,
    properties: { provisioningState: 'Succeeded', privateEndpoint: { id: endpoint.id },
      privateLinkServiceConnectionState: copy(connection.properties.privateLinkServiceConnectionState) },
  };
}

const gatewayLinks = gateway => gateway.properties.ipConfigurations.flatMap(({ id, properties }) =>
  [properties.subnet, properties.publicIPAddress].map(ref => [lower(ref.id), { id }]));
const natAddresses = gateway => items(gateway.properties?.publicIpAddresses).map(({ id }) => [lower(id), { id: gateway.id }]);
const inlineSubnet = ({ id, name, type, properties }) => ({ id, name: leaf(name), type, properties });

/** What a stored record adds to the lists of others, for a size. */
export function linkedEntries(record) {
  // The parent supplies a fixed-width GUID when the target is read.
  if (record.type === 'Microsoft.Insights/privateLinkScopes/scopedResources') return [{ resourceId: record.id, scopeId: ' '.repeat(36) }];
  if (record.type === subnetType) return [inlineSubnet(record)];
  if (record.type === gatewayType) return gatewayLinks(record).map(([, link]) => link);
  if (record.type === natType) return natAddresses(record).map(([, gateway]) => gateway);
  if (record.type !== endpointType) return [];
  return endpointConnections(record).map(([id, each]) => connectionOf({ id, name: leaf(id), type: id.split('/').slice(6, 8).join('/') }, each, value => value));
}

/** Takes off a record what is not stored, because other resources decide it. */
export function withoutLinkedProperties(record) {
  if (record.type === 'Microsoft.Network/virtualNetworks') delete record.properties?.subnets;
  if (record.type === addressType) {
    delete record.properties?.natGateway;
    const owner = record.properties?.ipConfiguration?.id;
    if (typeof owner === 'string' && /\/Microsoft\.Network\/virtualNetworkGateways\//i.test(owner)) delete record.properties.ipConfiguration;
  }
  if (monitorTargets.has(record.type)) delete record.properties?.privateLinkScopedResources;
  delete record.properties?.privateEndpointConnections;
  if (record.type === 'Microsoft.ContainerRegistry/registries') delete record.properties?.dataEndpointHostNames;
  return record;
}

// A directly written subnet can hold an empty addressPrefix beside its addressPrefixes.
export const gatewayRange = subnet => subnetRange({ properties: { ...subnet?.properties, addressPrefix: subnet?.properties?.addressPrefix || undefined } });

// Peers take the last usable hosts of the subnet. Those of an ExpressRoute gateway follow those of the VPN gateway beside it.
function gatewayPeers(resources, { gatewayType: kind, ipConfigurations }) {
  const subnetOf = configurations => lower(configurations[0].properties.subnet.id), subnet = subnetOf(ipConfigurations);
  const beside = lower(kind) !== 'vpn' && resources.ofType(gatewayType).find(({ properties }) =>
    lower(properties.gatewayType) === 'vpn' && subnetOf(properties.ipConfigurations) === subnet);
  const range = gatewayRange(resources.get(subnet)), last = range?.size - 2 - (beside ? beside.properties.ipConfigurations.length : 0);
  return ipConfigurations.map(({ id, properties }, index) => {
    const address = resources.get(lower(properties.publicIPAddress.id))?.properties.ipAddress;
    return { ipconfigurationId: id, defaultBgpIpAddresses: last - index > 3 ? [intToIp(range.base + last - index)] : [],
      customBgpIpAddresses: [], tunnelIpAddresses: address ? [address] : [] };
  });
}

/** The login server of a registry or, with a region, its data endpoint there. */
export const registryHost = (name, region) => region ? `${name}.${region}.data.azurecr.io`.toLowerCase().replaceAll(' ', '') : `${name}.azurecr.io`;

/**
 * For the reads of one answer: a function that fills in, on a copy of a stored resource, what other resources decide.
 * These are the inline subnets of a virtual network, the addresses and links of a virtual network gateway, the NAT gateway of a public address and the private endpoint connections of a target.
 * With another `copy`, what it fills in can share values with the store, for a reader that only looks.
 */
export function linkedProperties(resources, copy = structuredClone) {
  let subnets, gateways, connections, links;
  return function linked(resource) {
    if (resource.type === gatewayType) {
      const bgpPeeringAddresses = gatewayPeers(resources, resource.properties);
      resource.properties = { ...resource.properties, bgpSettings: { ...resource.properties.bgpSettings,
        bgpPeeringAddress: bgpPeeringAddresses[0].defaultBgpIpAddresses[0], bgpPeeringAddresses } };
    }
    if (resource.type === subnetType || resource.type === addressType) {
      links ??= group(resources.ofType(gatewayType).flatMap(gatewayLinks));
      const found = copy(links.get(lower(resource.id)));
      if (found) resource.properties = { ...resource.properties, ...(resource.type === addressType ? { ipConfiguration: found[0] }
        : { ipConfigurations: [...items(resource.properties.ipConfigurations), ...found] }) };
    }
    if (resource.type?.startsWith('Microsoft.Network/privateDnsZones/') && !resource.type.endsWith('/virtualNetworkLinks')) {
      resource.properties = { ...resource.properties, isAutoRegistered: false };
      const record = JSON.stringify({ ...resource, apiVersion: undefined, etag: undefined, globalstack: undefined }, (_, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
      resource.etag = `"${createHash('sha256').update(record).digest('hex').slice(0, 32)}"`;
    }
    if (resource.type === 'Microsoft.ContainerRegistry/registries') {
      const { anonymousPullEnabled = false, dataEndpointEnabled = false } = resource.properties;
      resource.properties = { ...resource.properties, anonymousPullEnabled, dataEndpointEnabled, dataEndpointHostNames: dataEndpointEnabled && typeof resource.location === 'string'
        ? [registryHost(resource.name, resource.location)] : [] };
    }
    if (resource.type === 'Microsoft.Storage/storageAccounts/blobServices/containers') {
      const hasImmutabilityPolicy = resources.has(lower(resource.id) + '/immutabilitypolicies/default');
      resource.properties = { ...resource.properties, hasImmutabilityPolicy };
    }
    if (resource.type === 'Microsoft.Network/virtualNetworks') {
      subnets ??= group(resources.ofType(subnetType).map(subnet => [parentId(subnet.id), subnet]));
      const inline = (subnets.get(lower(resource.id)) ?? []).map(subnet => linked(copy(inlineSubnet(subnet))));
      resource.properties = { ...resource.properties, subnets: inline };
      return resource;
    }
    if (resource.type === addressType) {
      gateways ??= new Map(resources.ofType(natType).flatMap(natAddresses));
      const natGateway = gateways.get(lower(resource.id));
      if (natGateway) resource.properties = { ...resource.properties, natGateway: { ...natGateway } };
      return resource;
    }
    if (monitorTargets.has(resource.type)) {
      const links = resources.linkedTo(lower(resource.id));
      if (links.length) resource.properties = { ...resource.properties, privateLinkScopedResources: links.map(link => ({
        resourceId: link.id, scopeId: resources.get(parentId(link.id))?.properties.scopeId,
      })) };
    }
    if (!canBeTarget(resource.type)) return resource;
    const id = lower(resource.id);
    let found;
    if (resource.type === 'Microsoft.Insights/privateLinkScopes') {
      const linked = resources.linkedTo(id);
      if (linked.length) found = linked;
    } else {
      connections ??= group(resources.ofType(endpointType).flatMap(endpointConnections));
      found = connections.get(id);
    }
    if (found || alwaysListed.has(resource.type)) {
      resource.properties = { ...resource.properties, privateEndpointConnections: (found ?? []).map(each => connectionOf(resource, each, copy)) };
    }
    return resource;
  };
}
