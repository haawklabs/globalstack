import { gatewayRange } from '../../core/src/linked-properties.mjs';
import { gatewayDefaults, gatewayFlags } from '../../core/src/resource-store.mjs';
import { withoutTrailing } from '../../core/src/trim-run.mjs';
import { gap, missingNetworkReference, sameLocation } from './network-security-arm.mjs';
import { envelopedError, locationRequired } from './provider-validation-support.mjs';
import { hasDeferredExpression } from './server-support.mjs';
import { templateIdentityFlags } from './template-identity.mjs';

export function isGatewayPreflight(type) {
  return type.toLowerCase() === 'microsoft.network/virtualnetworkgateways';
}

const lower = value => String(value ?? '').toLowerCase();
const resourceName = /^[a-z0-9](?:[a-z0-9_.-]{0,78}[a-z0-9_])?$/i;
const string = value => typeof value === 'string';
const boolean = value => typeof value === 'boolean';
const plain = value => typeof value === 'object' && !Array.isArray(value);
const matches = pattern => value => string(value) && pattern.test(value);
const sku = matches(/^(Basic|Standard|HighPerformance|UltraPerformance|ErGw[1-3]AZ|ErGwScale|VpnGw[1-5](AZ)?)$/i);

const fixed = value => plain(value) ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, fixed(item)]))
  : Array.isArray(value) ? (input, deferred) => Array.isArray(input) && input.length === value.length && input.every((item, index) => item === value[index] || deferred(item))
  : input => input === value;

// The settings that are kept. An answer of a read is accepted as input.
const gatewayFields = {
  id: string, name: string, type: string, etag: string, location: string, tags: value => plain(value) && Object.values(value).every(string), identity: { type: matches(/^None$/i) },
  properties: {
    // Azure preflight rejected LocalGateway even though the 2024-05-01 schema lists it.
    gatewayType: matches(/^(Vpn|ExpressRoute)$/i), vpnType: matches(/^(PolicyBased|RouteBased)$/i),
    vpnGatewayGeneration: matches(/^(None|Generation[12])$/i), sku: { name: sku, tier: sku, capacity: Number.isInteger },
    ...Object.fromEntries([...gatewayFlags, 'enableDnsForwarding', 'enableHighBandwidthVpnGateway'].map(name => [name, boolean])),
    ...fixed(gatewayDefaults),
    provisioningState: string, resourceGuid: string, packetCaptureDiagnosticState: string,
    bgpSettings: { asn: Number.isInteger, peerWeight: Number.isInteger, bgpPeeringAddress: string, bgpPeeringAddresses: [{
      ipconfigurationId: string, defaultBgpIpAddresses: [string], tunnelIpAddresses: [string],
      customBgpIpAddresses: value => Array.isArray(value) && !value.length }] },
    ipConfigurations: [{ id: string, name: matches(resourceName), type: string, etag: string, properties: {
      subnet: { id: string }, publicIPAddress: { id: string }, privateIPAddress: string,
      privateIPAllocationMethod: matches(/^(Static|Dynamic)$/i), provisioningState: string } }],
  },
};

/** The path of the first field that is unknown or has a wrong value, or null. A null field was left out. */
function wrongField(value, fields, deferred, path = '') {
  if (deferred(value)) return null;
  if (typeof fields === 'function') return fields(value, deferred) ? null : path;
  const list = Array.isArray(fields);
  if (list !== Array.isArray(value) || typeof value !== 'object') return path;
  for (const [key, item] of Object.entries(value)) {
    const child = list ? `${path}[${key}]` : path ? `${path}.${key}` : key;
    if (item == null && !list) continue;
    if (item == null || !list && !Object.hasOwn(fields, key)) return child;
    const wrong = wrongField(item, list ? fields[0] : fields[key], deferred, child);
    if (wrong !== null) return wrong;
  }
  return null;
}

const addressLists = { virtualNetworkGateways: 'ipConfigurations', networkInterfaces: 'ipConfigurations', natGateways: 'publicIpAddresses',
  loadBalancers: 'frontendIPConfigurations', applicationGateways: 'frontendIPConfigurations' };
const kindOf = id => id.split('/').at(-2);
// A NAT gateway entry is itself the reference. An interface keeps only the nested one, a load balancer also the flat one.
const addressIds = (owner, entry) => (kindOf(owner) === 'natGateways' ? [entry?.id]
  : [entry?.properties?.publicIPAddress?.id, kindOf(owner) !== 'networkInterfaces' && entry?.publicIPAddress?.id])
  .filter(string).map(id => withoutTrailing(id, '/').toLowerCase());
const addressUser = (owner, entry) => string(entry.name) ? `${owner}/${addressLists[kindOf(owner)]}/${entry.name}` : owner;

/** Refuses `entries` of the resource `id` that name a public address in use. Only a gateway looks at more than the gateways. */
export function addressConflict(store, entries, id, types = ['virtualNetworkGateways']) {
  if (!Array.isArray(entries)) return null;
  const wanted = new Map(entries.flatMap(entry => addressIds(id, entry).map(address => [address, entry])));
  for (const type of types) {
    for (const item of store.resources.ofType('Microsoft.Network/' + type)) {
      const held = item.properties?.[addressLists[type]];
      if (lower(item.id) === lower(id) || !Array.isArray(held)) continue;
      for (const entry of held) {
        const address = addressIds(item.id, entry).find(key => wanted.has(key));
        if (address) return envelopedError(400, 'PublicIPAddressInUse', `Resource ${addressUser(id, wanted.get(address))} is referencing public IP address ${
          store.resources.get(address)?.id ?? address} that is already allocated to resource ${addressUser(item.id, entry)}.`);
      }
    }
  }
  return null;
}

/** The checks of a gateway write. Without a store, for a template, expressions and stored resources are left to the deployment. */
export function validateGateway(store, providerRoute, body, id) {
  const deferred = value => !store && string(value) && hasDeferredExpression(value);
  const fail = (code, message) => envelopedError(400, code, message);
  if (!resourceName.test(providerRoute.typePath.split('/').at(-1))) return fail('InvalidResourceName', 'Invalid virtual network gateway name.');
  if (!deferred(body.identity) && !deferred(body.identity?.type)) {
    const flags = templateIdentityFlags(body.identity);
    if (flags !== undefined && ![0, 2, 4].includes(flags)) {
      return fail('VpnGatewaySupportsUserAssignedIdentityTypeOnly', 'VPN gateways support only user-assigned identities.');
    }
  }
  if (!body.location) return locationRequired();
  const p = body.properties ?? {}, configs = p.ipConfigurations, vpn = string(p.gatewayType) && lower(p.gatewayType) === 'vpn';
  const basic = () => fail('PublicIpWithBasicSkuNotAllowedOnVPNGateways',
    `Basic IP configuration for VPN Virtual Network Gateways is not supported. Follow the link for more details : https://go.microsoft.com/fwlink/p/?linkid=2241350 ${id}`);
  if (vpn && !deferred(configs) && !(Array.isArray(configs) && configs.length)) return basic();
  const invalid = path => envelopedError(400, 'InvalidRequestFormat', 'Cannot parse the request.',
    [{ code: 'InvalidJson', message: `Missing, invalid or unsupported value. Path '${path}'.` }]);
  const wrong = wrongField(body, gatewayFields, deferred);
  if (wrong !== null) return invalid(wrong);
  if (deferred(p)) return null;
  if (!p.gatewayType) return invalid('properties.gatewayType');
  if (!deferred(p.sku)) {
    const { name, tier } = p.sku ?? {};
    if (!name) return invalid('properties.sku.name');
    if (!deferred(name) && (tier && !deferred(tier) && lower(tier) !== lower(name)
      || !deferred(p.gatewayType) && (vpn ? /^ErGw|^UltraPerformance/i : /^VpnGw/i).test(name))) {
      return fail('InvalidGatewaySkuSpecified', `Virtual network gateway Sku specified is not valid for gateway ${id}.`);
    }
    if (vpn && /^VpnGw[1-5]$/i.test(name)) return fail('NonAzSkusNotAllowedForVPNGateway',
      `VpnGw1-5 non-AZ SKUs are no longer supported for VPN gateways. Only VpnGw1-5AZ SKUs can be created going forward. ${id}`);
  }
  if (deferred(configs)) return null;
  if (!configs?.length) return invalid('properties.ipConfigurations');
  if (p.activeActive === true && configs.length !== 2) return fail('ActiveActiveGatewayMustHaveExactlyTwoIpConfigurations',
    `Gateway has ${configs.length} IP configurations specified for gateway ${id}. ActiveActive Gateway must be created with two IP configurations.`);
  const seen = new Set();
  const repeated = value => !deferred(value) && seen.size === seen.add(lower(value)).size;
  let gatewaySubnet;
  for (const [index, config] of configs.entries()) {
    const path = `properties.ipConfigurations[${index}]`;
    if (deferred(config)) continue;
    if (!config.name || repeated(config.name)) return invalid(path + '.name');
    if (deferred(config.properties)) continue;
    const [subnet, address] = [config.properties?.subnet, config.properties?.publicIPAddress].map(ref => deferred(ref) ? ref : ref?.id);
    if (!subnet) return fail('SubnetIsRequired', 'The gateway IP configuration requires a subnet.');
    if (!address || repeated(address)) return invalid(path + '.properties.publicIPAddress');
    for (const [ref, kind] of [[subnet, 'virtualNetworks/subnets'], [address, 'publicIPAddresses']]) {
      if (deferred(ref)) continue;
      const missing = missingNetworkReference(store, ref, kind, id);
      if (missing?.status === 400 && ref === address) return missing;
      const region = store?.resources.get(lower(ref).replace(/\/subnets\/[^/]+$/, ''))?.location;
      if (missing || lower(ref).split('/')[2] !== lower(providerRoute.subscriptionId) || store && !sameLocation(region, body.location)) {
        return fail('InvalidResourceReference', `Resource ${ref} referenced by resource ${id} was not found. Please make sure that the referenced resource exists, and that both resources are in the same region.`);
      }
    }
    if (!deferred(subnet)) {
      if (!lower(subnet).endsWith('/gatewaysubnet')) return fail('SubnetNameMustBeGatewaySubnet',
        `Subnet name ${subnet} is invalid for Gateway. Virtual Network Gateway can only be created in subnet with name 'GatewaySubnet'.`);
      gatewaySubnet ??= lower(subnet);
      if (lower(subnet) !== gatewaySubnet) return invalid(path + '.properties.subnet');
    }
    const { sku: addressSku, properties } = store?.resources.get(lower(address)) ?? {};
    if (store && vpn && (addressSku?.name !== 'Standard' || properties.publicIPAllocationMethod !== 'Static')) {
      return gap('A VPN gateway address other than Standard and static was not captured against Azure.');
    }
  }
  if (!store) return null;
  const conflict = addressConflict(store, configs, id, Object.keys(addressLists));
  if (conflict) return conflict;
  const beside = store.resources.ofType('Microsoft.Network/virtualNetworkGateways').filter(item => lower(item.id) !== lower(id)
    && lower(item.properties.ipConfigurations[0].properties.subnet.id) === gatewaySubnet);
  const other = beside.find(item => lower(item.properties.gatewayType) === lower(p.gatewayType));
  if (other && !vpn) return gap('A second ExpressRoute gateway in a virtual network was not captured against Azure.');
  if (other) return fail('MultipleGatewaysOfTypeVpnUseSameVnet',
    `The VPN gateway ${other.id} already exists in the virtual network. Delete it and retry.`);
  const range = gatewayRange(store.resources.get(gatewaySubnet));
  const peers = beside.reduce((sum, item) => sum + item.properties.ipConfigurations.length, configs.length);
  return range && peers <= range.size - 5 ? null
    : gap('A GatewaySubnet without an IPv4 address for each IP configuration was not captured against Azure.');
}
