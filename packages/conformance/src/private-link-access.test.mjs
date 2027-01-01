import assert from 'node:assert/strict';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { networkOriginOf, privateDnsZoneFor, privateLinkPath, tagNetworkOrigin } from '../../azure-data-plane/src/private-link-access.mjs';

const rg = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/g/providers';
const vnet = `${rg}/Microsoft.Network/virtualNetworks/net`, other = `${rg}/Microsoft.Network/virtualNetworks/other`;
const sql = `${rg}/Microsoft.Sql/servers/data`, vault = `${rg}/Microsoft.KeyVault/vaults/keys`;
const put = (store, id, type, properties = {}) => store.resources.set(id.toLowerCase(), { id, name: id.split('/').at(-1), type, properties });

function network() {
  const store = new ResourceStore();
  put(store, vnet, 'Microsoft.Network/virtualNetworks', { addressSpace: { addressPrefixes: ['10.40.0.0/16'] } });
  put(store, other, 'Microsoft.Network/virtualNetworks', { addressSpace: { addressPrefixes: ['10.50.0.0/16'] } });
  put(store, `${rg}/Microsoft.App/managedEnvironments/env`, 'Microsoft.App/managedEnvironments', { vnetConfiguration: { infrastructureSubnetId: `${vnet}/subnets/apps` } });
  put(store, `${rg}/Microsoft.App/containerApps/orders`, 'Microsoft.App/containerApps', { managedEnvironmentId: `${rg}/Microsoft.App/managedEnvironments/env` });
  put(store, `${rg}/Microsoft.Web/sites/fn`, 'Microsoft.Web/sites', { virtualNetworkSubnetId: `${vnet}/subnets/functions` });
  put(store, `${rg}/Microsoft.Web/sites/outside`, 'Microsoft.Web/sites', { virtualNetworkSubnetId: `${other}/subnets/functions` });
  put(store, `${rg}/Microsoft.Web/sites/plain`, 'Microsoft.Web/sites', {});
  for (const [name, target, group, zone] of [['pe-sql', sql, 'sqlServer', 'privatelink.database.windows.net'], ['pe-vault', vault, 'vault', 'privatelink.vaultcore.azure.net']]) {
    const endpoint = `${rg}/Microsoft.Network/privateEndpoints/${name}`, zoneId = `${rg}/Microsoft.Network/privateDnsZones/${zone}`;
    put(store, endpoint, 'Microsoft.Network/privateEndpoints', { subnet: { id: `${vnet}/subnets/endpoints` },
      privateLinkServiceConnections: [{ name, properties: { privateLinkServiceId: target, groupIds: [group] } }] });
    put(store, zoneId, 'Microsoft.Network/privateDnsZones');
    put(store, `${zoneId}/virtualNetworkLinks/link`, 'Microsoft.Network/privateDnsZones/virtualNetworkLinks', { virtualNetwork: { id: vnet } });
    put(store, `${endpoint}/privateDnsZoneGroups/default`, 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups',
      { privateDnsZoneConfigs: [{ name, properties: { privateDnsZoneId: zoneId } }] });
  }
  return store;
}

test('private DNS zone names follow the Private Link zone for each service suffix', () => {
  assert.equal(privateDnsZoneFor('data.database.windows.net'), 'privatelink.database.windows.net');
  assert.equal(privateDnsZoneFor('keys.vault.azure.net'), 'privatelink.vaultcore.azure.net');
  assert.equal(privateDnsZoneFor('acct.documents.azure.com'), 'privatelink.documents.azure.com');
});

test('workloads integrated with the endpoint network reach the resource privately', () => {
  const store = network();
  for (const caller of [`${rg}/Microsoft.App/containerApps/orders`, `${rg}/Microsoft.Web/sites/fn`]) {
    assert.deepEqual(privateLinkPath(store, { callerResourceId: caller, targetResourceId: sql, groupId: 'sqlServer', hostname: 'data.database.windows.net' }), { private: true });
    assert.deepEqual(privateLinkPath(store, { callerResourceId: caller, targetResourceId: vault, groupId: 'vault', hostname: 'keys.vault.azure.net' }), { private: true });
  }
});

test('every other caller is public, with the missing piece named', () => {
  const store = network(), fn = `${rg}/Microsoft.Web/sites/fn`;
  const path = input => privateLinkPath(store, { targetResourceId: sql, groupId: 'sqlServer', hostname: 'data.database.windows.net', ...input });
  assert.equal(path({ callerResourceId: null }).reason, 'public-caller');
  assert.equal(path({ callerResourceId: `${rg}/Microsoft.Web/sites/plain` }).reason, 'caller-not-integrated');
  assert.equal(path({ callerResourceId: `${rg}/Microsoft.Web/sites/outside` }).reason, 'no-approved-private-endpoint');
  assert.equal(path({ callerResourceId: fn, groupId: 'other' }).reason, 'no-approved-private-endpoint');
  store.resources.get(`${rg}/Microsoft.Network/privateDnsZones/privatelink.database.windows.net/virtualNetworkLinks/link`.toLowerCase()).properties.virtualNetwork.id = other;
  assert.equal(path({ callerResourceId: fn }).reason, 'private-dns-not-linked');
  const endpoint = store.resources.get(`${rg}/Microsoft.Network/privateEndpoints/pe-sql`.toLowerCase());
  endpoint.properties = { ...endpoint.properties, privateLinkServiceConnections: [],
    manualPrivateLinkServiceConnections: [{ name: 'm', properties: { privateLinkServiceId: sql, groupIds: ['sqlServer'] } }] };
  assert.equal(path({ callerResourceId: fn, hostname: null }).reason, 'no-approved-private-endpoint', 'manual connections wait for approval');
});

test('the network origin is carried on the request object, not in headers', () => {
  const req = { headers: { 'x-globalstack-network-origin': 'spoofed' } };
  assert.equal(networkOriginOf(req), null);
  assert.equal(networkOriginOf(tagNetworkOrigin(req, `${rg}/Microsoft.Web/sites/fn`)), `${rg}/Microsoft.Web/sites/fn`);
});

test('private DNS lookup visits resources linearly when many endpoints have no DNS', () => {
  const store = network();
  const example = store.resources.get(`${rg}/Microsoft.Network/privateEndpoints/pe-sql`.toLowerCase());
  store.resources.delete(`${example.id}/privateDnsZoneGroups/default`.toLowerCase());
  for (let i = 0; i < 100; i++) put(store, `${example.id}-${i}`, example.type, example.properties);
  let visits = 0;
  const values = store.resources.values.bind(store.resources);
  store.resources.values = function* () {
    for (const resource of values()) {
      visits++;
      yield resource;
    }
  };
  assert.equal(privateLinkPath(store, { callerResourceId: `${rg}/Microsoft.Web/sites/fn`, targetResourceId: sql,
    groupId: 'sqlServer', hostname: 'data.database.windows.net' }).reason, 'private-dns-not-linked');
  assert.ok(visits <= 3 * store.resources.size, `${visits} visits`);
});

test('malformed stored associations cannot grant access or stop the network decision', () => {
  for (const [resource, field, value] of [
    ['pe-sql', 'privateLinkServiceConnections', {}],
    ['pe-sql', 'privateLinkServiceConnections', [{ properties: { privateLinkServiceId: sql, groupIds: {} } }]],
    ['pe-sql/privateDnsZoneGroups/default', 'privateDnsZoneConfigs', [null]],
    ['pe-sql/privateDnsZoneGroups/default', 'privateDnsZoneConfigs', {}],
  ]) {
    const store = network();
    const id = `${rg}/Microsoft.Network/privateEndpoints/${resource}`;
    store.resources.get(id.toLowerCase()).properties[field] = value;
    assert.equal(privateLinkPath(store, { callerResourceId: `${rg}/Microsoft.Web/sites/fn`, targetResourceId: sql,
      groupId: 'sqlServer', hostname: 'data.database.windows.net' }).private, false, field);
  }
});

test('an approved connection is case insensitive and needs an existing DNS zone', () => {
  const store = network();
  const endpoint = store.resources.get(`${rg}/Microsoft.Network/privateEndpoints/pe-sql`.toLowerCase());
  endpoint.properties.privateLinkServiceConnections[0].properties.privateLinkServiceConnectionState = { status: 'APPROVED' };
  const route = { callerResourceId: `${rg}/Microsoft.Web/sites/fn`, targetResourceId: sql,
    groupId: 'sqlServer', hostname: 'data.database.windows.net' };
  assert.equal(privateLinkPath(store, route).private, true);
  endpoint.properties.privateLinkServiceConnections[0].properties.privateLinkServiceConnectionState.status = 'Approved';
  store.resources.delete(`${rg}/Microsoft.Network/privateDnsZones/privatelink.database.windows.net`.toLowerCase());
  assert.equal(privateLinkPath(store, route).private, false);
});
