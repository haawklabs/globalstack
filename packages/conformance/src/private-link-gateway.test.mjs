import assert from 'node:assert/strict';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createCognitiveServicesRouter } from '../../azure-data-plane/src/cognitive-services-router.mjs';
import { createContainerAppRouter } from '../../azure-data-plane/src/container-app-router.mjs';
import { createApiManagementRouter } from '../../azure-data-plane/src/api-management-router.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { tagNetworkOrigin } from '../../azure-data-plane/src/private-link-access.mjs';

const subscription = '00000000-0000-0000-0000-000000000000', group = `/subscriptions/${subscription}/resourceGroups/g/providers`;
const vnet = `${group}/Microsoft.Network/virtualNetworks/net`, apim = `${group}/Microsoft.ApiManagement/service/gw`;
const put = (store, id, type, properties = {}, extra = {}) => store.resources.set(id.toLowerCase(), { id, name: id.split('/').at(-1), type, properties, ...extra });

// A VNet-injected gateway and a private endpoint (with linked DNS zone) for target in group.
function network(store, target, groupId, zoneName) {
  put(store, vnet, 'Microsoft.Network/virtualNetworks');
  put(store, apim, 'Microsoft.ApiManagement/service', { virtualNetworkType: 'External', virtualNetworkConfiguration: { subnetResourceId: `${vnet}/subnets/apim` } });
  const endpoint = `${group}/Microsoft.Network/privateEndpoints/pe-${groupId}`, zone = `${group}/Microsoft.Network/privateDnsZones/${zoneName}`;
  put(store, endpoint, 'Microsoft.Network/privateEndpoints', { subnet: { id: `${vnet}/subnets/endpoints` },
    privateLinkServiceConnections: [{ name: groupId, properties: { privateLinkServiceId: target, groupIds: [groupId] } }] });
  put(store, zone, 'Microsoft.Network/privateDnsZones');
  put(store, `${zone}/virtualNetworkLinks/link`, 'Microsoft.Network/privateDnsZones/virtualNetworkLinks', { virtualNetwork: { id: vnet } });
  put(store, `${endpoint}/privateDnsZoneGroups/default`, 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups', { privateDnsZoneConfigs: [{ name: groupId, properties: { privateDnsZoneId: zone } }] });
  return endpoint;
}

const response = () => { let resolve; const done = new Promise(r => { resolve = r; });
  return { done, writeHead(status) { this.status = status; }, setHeader() {}, end(body) { resolve({ status: this.status, body: body ? JSON.parse(body) : null }); } }; };

test('a Cognitive Services account with public access disabled serves callers that reach it over Private Link', async () => {
  const store = new ResourceStore(), router = createCognitiveServicesRouter({ store, modelsUrl: 'http://models.local' });
  const account = `${group}/Microsoft.CognitiveServices/accounts/cs`;
  put(store, account, 'Microsoft.CognitiveServices/accounts', { publicNetworkAccess: 'Disabled' });
  router.registerAccount({ resourceId: account, kind: 'ContentSafety', subdomain: 'cs' });
  const call = async origin => {
    const res = response();
    router.handler()(tagNetworkOrigin(Object.assign(Object.create(null), { method: 'POST', url: '/contentsafety/text:analyze?api-version=2024-09-01',
      headers: { host: 'cs.cognitiveservices.azure.com', 'content-type': 'application/json' }, on() {}, socket: {} }), origin), res);
    return res.done;
  };
  assert.equal((await call(null)).status, 403);
  network(store, account, 'account', 'privatelink.cognitiveservices.azure.com');
  assert.equal((await call(null)).status, 403, 'a public caller stays denied');
  assert.notEqual((await call(apim)).status, 403, 'the injected gateway passes the network check');
});

test('apps in an internal Container Apps environment accept connections only from its virtual network', async () => {
  const store = new ResourceStore(), router = createContainerAppRouter({ store });
  const environment = `${group}/Microsoft.App/managedEnvironments/env`, app = `${group}/Microsoft.App/containerApps/stub`;
  put(store, vnet, 'Microsoft.Network/virtualNetworks');
  put(store, environment, 'Microsoft.App/managedEnvironments', { vnetConfiguration: { infrastructureSubnetId: `${vnet}/subnets/apps`, internal: true } });
  put(store, apim, 'Microsoft.ApiManagement/service', { virtualNetworkType: 'External', virtualNetworkConfiguration: { subnetResourceId: `${vnet}/subnets/apim` } });
  put(store, `${group}/Microsoft.ApiManagement/service/outside`, 'Microsoft.ApiManagement/service', {});
  const resource = { id: app, name: 'stub', type: 'Microsoft.App/containerApps', properties: { managedEnvironmentId: environment,
    configuration: { activeRevisionsMode: 'Single', ingress: { external: true, transport: 'http', fqdn: 'stub.env.example.test' } } } };
  store.resources.set(app.toLowerCase(), resource); router.sync(resource);
  const call = async origin => {
    let destroyed = false; const res = response();
    const req = tagNetworkOrigin({ method: 'GET', url: '/healthz', headers: { host: 'stub.env.example.test' }, socket: { encrypted: true, destroy() { destroyed = true; } } }, origin);
    await router.handler()(req, res);
    return destroyed ? { status: 0 } : res.done;
  };
  assert.equal((await call(null)).status, 0, 'no public route');
  assert.equal((await call(`${group}/Microsoft.ApiManagement/service/outside`)).status, 0, 'a caller outside the network cannot connect');
  assert.notEqual((await call(apim)).status, 0, 'the injected gateway in the same network reaches the app');
});

test('the gateway cache follows Redis reachability: public, or Private Link when public access is disabled', () => {
  const store = new ResourceStore(), runtime = createEmulatorRuntime({ store });
  const redis = `${group}/Microsoft.Cache/redisEnterprise/cache`;
  put(store, redis, 'Microsoft.Cache/redisEnterprise', { publicNetworkAccess: 'Enabled', hostName: 'cache.westus2.redis.azure.net' }, { location: 'westus2' });
  put(store, apim, 'Microsoft.ApiManagement/service', {});
  const reachable = () => runtime.apiManagementRouter.proxyOptions.cacheReachable({ serviceName: 'gw', cacheResourceId: `https://management.azure.com${redis}/databases/default` });
  assert.equal(reachable(), true);
  store.resources.get(redis.toLowerCase()).properties.publicNetworkAccess = 'Disabled';
  assert.equal(reachable(), false, 'a gateway outside any network loses the cache');
  const endpoint = network(store, redis, 'redisEnterprise', 'privatelink.redis.azure.net');
  assert.equal(reachable(), true, 'the injected gateway reaches Redis over its private endpoint');
  store.resources.delete(endpoint.toLowerCase());
  assert.equal(reachable(), false, 'removing the private endpoint is an outage');

  const router = createApiManagementRouter({ cacheReachable: () => false });
  router.registerService({ serviceName: 'gw' });
  router.registerChild({ serviceName: 'gw', typePath: 'service/gw/caches/default', properties: { useFromLocation: 'default', resourceId: redis } });
  assert.equal(router.gatewayFor(router.services.get('gw'), null, 'gw.azure-api.net').semanticCache(), null, 'an unreachable cache is skipped');
  return runtime.dispose();
});
