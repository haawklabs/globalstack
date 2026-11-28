import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createPostgresArmConnectionResolver } from '../../azure-data-plane/src/postgres-arm-connection.mjs';
import { createStorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';
import { tagNetworkOrigin } from '../../azure-data-plane/src/private-link-access.mjs';

const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/g/providers';
const vnet = `${group}/Microsoft.Network/virtualNetworks/net`, app = `${group}/Microsoft.App/containerApps/ingest`;
const put = (store, id, type, properties = {}) => store.resources.set(id.toLowerCase(), { id, name: id.split('/').at(-1), type, location: 'westus2', properties });

function network(store, target, groupId, zoneName) {
  put(store, vnet, 'Microsoft.Network/virtualNetworks');
  put(store, `${group}/Microsoft.App/managedEnvironments/env`, 'Microsoft.App/managedEnvironments', { vnetConfiguration: { infrastructureSubnetId: `${vnet}/subnets/apps` } });
  put(store, app, 'Microsoft.App/containerApps', { environmentId: `${group}/Microsoft.App/managedEnvironments/env` });
  const endpoint = `${group}/Microsoft.Network/privateEndpoints/pe-${groupId}`, zone = `${group}/Microsoft.Network/privateDnsZones/${zoneName}`;
  put(store, endpoint, 'Microsoft.Network/privateEndpoints', { subnet: { id: `${vnet}/subnets/endpoints` },
    privateLinkServiceConnections: [{ name: groupId, properties: { privateLinkServiceId: target, groupIds: [groupId] } }] });
  put(store, zone, 'Microsoft.Network/privateDnsZones');
  put(store, `${zone}/virtualNetworkLinks/link`, 'Microsoft.Network/privateDnsZones/virtualNetworkLinks', { virtualNetwork: { id: vnet } });
  put(store, `${endpoint}/privateDnsZoneGroups/default`, 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups', { privateDnsZoneConfigs: [{ name: groupId, properties: { privateDnsZoneId: zone } }] });
}

test('a private PostgreSQL server admits workloads over Private Link without a firewall rule', async () => {
  const store = new ResourceStore(), host = 'pilotdb.postgres.database.azure.com', server = `${group}/Microsoft.DBforPostgreSQL/flexibleServers/pilotdb`;
  put(store, server, 'Microsoft.DBforPostgreSQL/flexibleServers', { fullyQualifiedDomainName: host,
    authConfig: { activeDirectoryAuth: 'Enabled', passwordAuth: 'Disabled' }, network: { publicNetworkAccess: 'Disabled' } });
  store.resources.set(`${server}/administrators/principal`.toLowerCase(), { properties: { principalName: 'admin', tenantId: 'tenant', principalType: 'ServicePrincipal' } });
  const resolver = caller => createPostgresArmConnectionResolver({ store, serverHost: host, caller,
    backend: { host: '127.0.0.1', port: 5432, user: 'backend', password: 'synthetic-test-only' },
    resolveSource: () => { throw new Error('the public egress path must not be consulted'); } });
  const request = { user: 'admin', database: 'postgres', serverName: host, sourceIp: '172.20.0.2', principalId: 'principal', tenantId: 'tenant' };
  await assert.rejects(resolver(null)(request), /public network access is disabled/);
  await assert.rejects(resolver(app)(request), /public network access is disabled/, 'an unintegrated workload is public');
  network(store, server, 'postgresqlServer', 'privatelink.postgres.database.azure.com');
  assert.equal((await resolver(app)(request)).user, 'backend');
  await assert.rejects(resolver(null)(request), /public network access is disabled/);
});

test('a storage account with public access disabled serves only callers that reach it over Private Link', async t => {
  const store = new ResourceStore(), router = createStorageDataPlaneRouter({ store });
  const account = `${group}/Microsoft.Storage/storageAccounts/landing`;
  put(store, account, 'Microsoft.Storage/storageAccounts', { publicNetworkAccess: 'Disabled', allowSharedKeyAccess: false });
  router.registerStorageAccount({ accountName: 'landing', accountKey: Buffer.alloc(32).toString('base64'), resourceId: account, allowSharedKeyAccess: false });
  const listen = async handler => { const server = createServer(handler); await new Promise(done => server.listen(0, '127.0.0.1', done));
    t.after(() => new Promise(done => server.close(done))); return server.address().port; };
  const publicPort = await listen(router.blobHandler()), privatePort = await listen((req, res) => router.blobHandler()(tagNetworkOrigin(req, app), res));
  const get = port => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/transcripts/a.json', headers: { host: 'landing.blob.core.windows.net', 'x-ms-version': '2023-11-03' } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, code: /<Code>([^<]+)<\/Code>/.exec(Buffer.concat(chunks).toString())?.[1] }));
    });
    req.on('error', reject); req.end();
  });
  assert.deepEqual(await get(publicPort), { status: 403, code: 'AuthorizationFailure' });
  network(store, account, 'blob', 'privatelink.blob.core.windows.net');
  assert.deepEqual(await get(publicPort), { status: 403, code: 'AuthorizationFailure' }, 'a public caller stays denied');
  assert.notEqual((await get(privatePort)).code, 'AuthorizationFailure', 'the integrated workload passes the network check');
});

test('a storage firewall that denies by default admits private endpoints, listed subnets and listed addresses only', async t => {
  const store = new ResourceStore(), router = createStorageDataPlaneRouter({ store });
  const account = `${group}/Microsoft.Storage/storageAccounts/landing`, acls = { defaultAction: 'Deny', bypass: 'AzureServices' };
  put(store, account, 'Microsoft.Storage/storageAccounts', { publicNetworkAccess: 'Enabled', allowSharedKeyAccess: false, networkAcls: acls });
  router.registerStorageAccount({ accountName: 'landing', accountKey: Buffer.alloc(32).toString('base64'), resourceId: account, allowSharedKeyAccess: false });
  const listen = async handler => { const server = createServer(handler); await new Promise(done => server.listen(0, '127.0.0.1', done));
    t.after(() => new Promise(done => server.close(done))); return server.address().port; };
  const publicPort = await listen(router.blobHandler()), appPort = await listen((req, res) => router.blobHandler()(tagNetworkOrigin(req, app), res));
  const code = port => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/transcripts/a.json', headers: { host: 'landing.blob.core.windows.net', 'x-ms-version': '2023-11-03' } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve(/<Code>([^<]+)<\/Code>/.exec(Buffer.concat(chunks).toString())?.[1]));
    });
    req.on('error', reject); req.end();
  });
  network(store, account, 'blob', 'privatelink.blob.core.windows.net');
  assert.equal(await code(publicPort), 'AuthorizationFailure', 'a public client without an IP rule is denied');
  assert.notEqual(await code(appPort), 'AuthorizationFailure', 'the private endpoint bypasses the firewall');
  store.resources.delete(`${group}/Microsoft.Network/privateEndpoints/pe-blob`.toLowerCase());
  assert.equal(await code(appPort), 'AuthorizationFailure', 'an integrated workload without an endpoint or rule is denied');
  acls.virtualNetworkRules = [{ id: `${vnet}/subnets/apps`, action: 'Allow' }];
  assert.notEqual(await code(appPort), 'AuthorizationFailure', 'a listed subnet passes');
  acls.ipRules = [{ value: '10.0.0.0/8', action: 'Allow' }];
  assert.equal(await code(publicPort), 'AuthorizationFailure', 'an address outside the rule is denied');
  acls.ipRules = [{ value: '127.0.0.0/24', action: 'Allow' }];
  assert.notEqual(await code(publicPort), 'AuthorizationFailure', 'a listed address passes');
});
