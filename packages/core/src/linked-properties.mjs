import { createHash } from 'node:crypto';

const lower = value => String(value ?? '').toLowerCase();
const leaf = name => name.split('/').at(-1);
const items = value => (Array.isArray(value) ? value : []);
const parentId = id => lower(id).split('/').slice(0, -2).join('/');
const subnetType = 'Microsoft.Network/virtualNetworks/subnets', endpointType = 'Microsoft.Network/privateEndpoints';
const natType = 'Microsoft.Network/natGateways', addressType = 'Microsoft.Network/publicIPAddresses';
// The list of these is there also when it is empty. For a storage account that is captured.
const alwaysListed = new Set(['Microsoft.Storage/storageAccounts', 'Microsoft.Web/staticSites']);
// A private endpoint connects to a top-level resource, and of the network types here only to an application gateway.
const canBeTarget = type => type?.split('/').length === 2 && (!type.startsWith('Microsoft.Network/') || type.endsWith('/applicationGateways'));

function group(entries) {
  const groups = new Map();
  for (const [key, value] of entries) groups.has(key) ? groups.get(key).push(value) : groups.set(key, [value]);
  return groups;
}

function endpointConnections(endpoint) {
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

const natAddresses = gateway => items(gateway.properties?.publicIpAddresses).map(({ id }) => [lower(id), { id: gateway.id }]);
const inlineSubnet = ({ id, name, type, properties }) => ({ id, name: leaf(name), type, properties });

/** What a stored record adds to the lists of others, for a size. */
export function linkedEntries(record) {
  if (record.type === subnetType) return [inlineSubnet(record)];
  if (record.type === natType) return natAddresses(record).map(([, gateway]) => gateway);
  if (record.type !== endpointType) return [];
  return endpointConnections(record).map(([id, each]) => connectionOf({ id, name: leaf(id), type: id.split('/').slice(6, 8).join('/') }, each, value => value));
}

/** Takes off a record what is not stored, because other resources decide it. */
export function withoutLinkedProperties(record) {
  if (record.type === 'Microsoft.Network/virtualNetworks') delete record.properties?.subnets;
  if (record.type === addressType) delete record.properties?.natGateway;
  delete record.properties?.privateEndpointConnections;
  if (record.type === 'Microsoft.ContainerRegistry/registries') delete record.properties?.dataEndpointHostNames;
  return record;
}

/** The login server of a registry or, with a region, its data endpoint there. */
export const registryHost = (name, region) => region ? `${name}.${region}.data.azurecr.io`.toLowerCase().replaceAll(' ', '') : `${name}.azurecr.io`;

/**
 * For the reads of one answer: a function that fills in, on a copy of a stored resource, what other resources decide.
 * These are the inline subnets of a virtual network, the NAT gateway of a public address and the private endpoint connections of a target.
 * With another `copy`, what it fills in can share values with the store, for a reader that only looks.
 */
export function linkedProperties(resources, copy = structuredClone) {
  let subnets, gateways, connections;
  return resource => {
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
      const inline = (subnets.get(lower(resource.id)) ?? []).map(subnet => copy(inlineSubnet(subnet)));
      resource.properties = { ...resource.properties, subnets: inline };
      return resource;
    }
    if (resource.type === addressType) {
      gateways ??= new Map(resources.ofType(natType).flatMap(natAddresses));
      const natGateway = gateways.get(lower(resource.id));
      if (natGateway) resource.properties = { ...resource.properties, natGateway: { ...natGateway } };
      return resource;
    }
    if (!canBeTarget(resource.type)) return resource;
    connections ??= group(resources.ofType(endpointType).flatMap(endpointConnections));
    const found = connections.get(lower(resource.id));
    if (found || alwaysListed.has(resource.type)) {
      resource.properties = { ...resource.properties, privateEndpointConnections: (found ?? []).map(each => connectionOf(resource, each, copy)) };
    }
    return resource;
  };
}
