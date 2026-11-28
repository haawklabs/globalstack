import assert from 'node:assert/strict';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createCosmosItemHandler } from '../../azure-data-plane/src/cosmos-item-router.mjs';
import { tagNetworkOrigin } from '../../azure-data-plane/src/private-link-access.mjs';

const subscription = '00000000-0000-0000-0000-000000000000', group = `/subscriptions/${subscription}/resourceGroups/g`;
const accountId = `${group}/providers/Microsoft.DocumentDB/databaseAccounts/memory`, site = `${group}/providers/Microsoft.Web/sites/worker`;

test('a Cosmos account with public network access disabled serves only workloads with a Private Link path', async () => {
  const store = new ResourceStore(), { publicKey, privateKey } = await generateKeyPair('RS256'), issuer = 'https://identity.globalstack.test/';
  const trust = { issuer, tenantId: subscription, subscriptionIds: [subscription], jwks: { keys: [{ ...await exportJWK(publicKey), kid: 'test', alg: 'RS256', use: 'sig' }] } };
  const put = (id, type, properties = {}) => store.resources.set(id.toLowerCase(), { id, name: id.split('/').at(-1), type, properties });
  put(accountId, 'Microsoft.DocumentDB/databaseAccounts', { disableLocalAuth: true, publicNetworkAccess: 'Disabled', provisioningState: 'Succeeded' });
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ tid: subscription, oid: '11111111-1111-4111-8111-111111111111' }).setProtectedHeader({ alg: 'RS256', kid: 'test' })
    .setIssuer(issuer).setAudience('https://cosmos.azure.com').setIssuedAt(now).setNotBefore(now - 10).setExpirationTime(now + 300).sign(privateKey);
  const handler = createCosmosItemHandler({ resourceStore: store, itemStore: null, trusts: [trust] });
  const call = origin => new Promise(resolve => {
    const req = tagNetworkOrigin({ method: 'GET', url: '/dbs/agent/colls/memory/docs/item-1',
      headers: { host: 'memory.documents.azure.com', authorization: encodeURIComponent(`type=aad&ver=1.0&sig=${token}`), 'x-ms-documentdb-partitionkey': '["C001"]', 'x-ms-version': '2018-12-31', 'x-ms-date': new Date().toUTCString() } }, origin);
    const res = { writeHead(status) { this.status = status; }, end(body) { resolve({ status: this.status, body: JSON.parse(body) }); } };
    handler(req, res);
  });
  const denied = await call(null);
  assert.equal(denied.status, 403);
  assert.match(denied.body.message, /blocked by your Cosmos DB account firewall settings/);
  assert.equal((await call(site)).status, 403, 'an unintegrated workload is public');

  const vnet = `${group}/providers/Microsoft.Network/virtualNetworks/net`, endpoint = `${group}/providers/Microsoft.Network/privateEndpoints/pe-cosmos`;
  const zone = `${group}/providers/Microsoft.Network/privateDnsZones/privatelink.documents.azure.com`;
  put(vnet, 'Microsoft.Network/virtualNetworks'); put(site, 'Microsoft.Web/sites', { virtualNetworkSubnetId: `${vnet}/subnets/functions` });
  put(endpoint, 'Microsoft.Network/privateEndpoints', { subnet: { id: `${vnet}/subnets/endpoints` },
    privateLinkServiceConnections: [{ name: 'cosmos', properties: { privateLinkServiceId: accountId, groupIds: ['Sql'] } }] });
  put(zone, 'Microsoft.Network/privateDnsZones');
  put(`${zone}/virtualNetworkLinks/link`, 'Microsoft.Network/privateDnsZones/virtualNetworkLinks', { virtualNetwork: { id: vnet } });
  put(`${endpoint}/privateDnsZoneGroups/default`, 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups', { privateDnsZoneConfigs: [{ name: 'cosmos', properties: { privateDnsZoneId: zone } }] });
  const reached = await call(site);
  assert.equal(reached.status, 503, 'the private caller passes the network gate and reaches item storage');
  assert.equal(reached.body.message, 'Durable item storage is unavailable.');
  assert.equal((await call(null)).status, 403);
});
