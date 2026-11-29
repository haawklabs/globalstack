import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createSearchRouter } from '../../azure-data-plane/src/search-router.mjs';
import { runBlobIndexer } from '../../azure-data-plane/src/search-blob-indexer.mjs';
import { tagNetworkOrigin } from '../../azure-data-plane/src/private-link-access.mjs';

const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/g/providers';
const vnet = `${group}/Microsoft.Network/virtualNetworks/net`, app = `${group}/Microsoft.App/containerApps/api`;
const service = `${group}/Microsoft.Search/searchServices/finder`;
const put = (store, id, type, properties = {}) => store.resources.set(id.toLowerCase(), { id, name: id.split('/').at(-1), type, properties });

function privateEndpoint(store) {
  put(store, vnet, 'Microsoft.Network/virtualNetworks');
  put(store, `${group}/Microsoft.App/managedEnvironments/env`, 'Microsoft.App/managedEnvironments', { vnetConfiguration: { infrastructureSubnetId: `${vnet}/subnets/apps` } });
  put(store, app, 'Microsoft.App/containerApps', { environmentId: `${group}/Microsoft.App/managedEnvironments/env` });
  const endpoint = `${group}/Microsoft.Network/privateEndpoints/pe-search`, zone = `${group}/Microsoft.Network/privateDnsZones/privatelink.search.windows.net`;
  put(store, endpoint, 'Microsoft.Network/privateEndpoints', { subnet: { id: `${vnet}/subnets/endpoints` },
    privateLinkServiceConnections: [{ name: 'search', properties: { privateLinkServiceId: service, groupIds: ['searchService'] } }] });
  put(store, zone, 'Microsoft.Network/privateDnsZones');
  put(store, `${zone}/virtualNetworkLinks/link`, 'Microsoft.Network/privateDnsZones/virtualNetworkLinks', { virtualNetwork: { id: vnet } });
  put(store, `${endpoint}/privateDnsZoneGroups/default`, 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups', { privateDnsZoneConfigs: [{ name: 'search', properties: { privateDnsZoneId: zone } }] });
}

test('a Search service honours public network access, private endpoints and IP rules', async t => {
  const store = new ResourceStore(), router = createSearchRouter({ store });
  put(store, service, 'Microsoft.Search/searchServices', { publicNetworkAccess: 'Disabled' });
  router.registerService({ serviceName: 'finder', resourceId: service });
  const listen = async handler => { const server = createServer(handler); await new Promise(done => server.listen(0, '127.0.0.1', done));
    t.after(() => new Promise(done => server.close(done))); return server.address().port; };
  const publicPort = await listen(router.handler()), appPort = await listen((req, res) => router.handler()(tagNetworkOrigin(req, app), res));
  const key = store.listSearchAdminKeys({ subscriptionId: '00000000-0000-0000-0000-000000000000', resourceGroupName: 'g', providerNamespace: 'Microsoft.Search', typePath: 'searchServices/finder' }).primaryKey;
  const status = port => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/indexes?api-version=2024-07-01', headers: { host: 'finder.search.windows.net', 'api-key': key } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject); req.end();
  });
  assert.equal(await status(publicPort), 403, 'public access disabled refuses a public caller');
  assert.equal(await status(appPort), 403, 'a workload without a private endpoint is refused');
  privateEndpoint(store);
  assert.equal(await status(appPort), 200, 'the private endpoint admits the integrated workload');
  assert.equal(await status(publicPort), 403, 'a public caller stays refused');

  const resource = store.resources.get(service.toLowerCase());
  resource.properties = { publicNetworkAccess: 'Enabled', networkRuleSet: { ipRules: [{ value: '10.0.0.0/8' }] } };
  assert.equal(await status(publicPort), 403, 'an address outside the IP rules is refused');
  resource.properties.networkRuleSet.ipRules = [{ value: '127.0.0.1' }];
  assert.equal(await status(publicPort), 200, 'a listed address is admitted');
  resource.properties = { publicNetworkAccess: 'Enabled' };
  assert.equal(await status(publicPort), 200, 'an open service admits public callers');
});

test('the Search Blob indexer goes through the storage firewall only with the trusted-service exception', () => {
  const store = new ResourceStore();
  const storageId = `${group}/Microsoft.Storage/storageAccounts/docs`;
  put(store, service, 'Microsoft.Search/searchServices');
  store.resources.get(service.toLowerCase()).identity = { principalId: 'search-principal' };
  put(store, storageId, 'Microsoft.Storage/storageAccounts', { publicNetworkAccess: 'Enabled', networkAcls: { defaultAction: 'Deny', bypass: 'None' } });
  put(store, `${storageId}/providers/Microsoft.Authorization/roleAssignments/read`, 'Microsoft.Authorization/roleAssignments', { scope: storageId, principalId: 'search-principal',
    roleDefinitionId: '/subscriptions/00000000-0000-0000-0000-000000000000/providers/Microsoft.Authorization/roleDefinitions/2a2b9908-6ea1-4ae2-8e65-a410df84e7d1' });
  const index = { fields: [{ name: 'document_id', key: true }], documents: new Map() };
  const searchService = { resourceId: service, dataSources: new Map([['src', { definition: { credentials: { connectionString: `ResourceId=${storageId};` }, container: { name: 'clean' } } }]]),
    indexes: new Map([['idx', index]]) };
  const indexer = { definition: { dataSourceName: 'src', targetIndexName: 'idx' } };
  const run = () => runBlobIndexer({ service: searchService, indexer, store, storageRouter: { searchBlobs: () => [] } });
  assert.match(run().errors[0]?.errorMessage ?? '', /firewall denies the indexer/);
  store.resources.get(storageId.toLowerCase()).properties.networkAcls.bypass = 'AzureServices';
  assert.equal(run().status, 'success', 'trusted Azure services pass the firewall');
  store.resources.get(storageId.toLowerCase()).properties.publicNetworkAccess = 'Disabled';
  assert.match(run().errors[0]?.errorMessage ?? '', /public network access disabled/);
});
