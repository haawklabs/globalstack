import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createAksClusterManager } from '../../azure-data-plane/src/aks-cluster-manager.mjs';
import { createDatabricksWorkspaceService } from '../../azure-data-plane/src/databricks-workspace.mjs';
import { createDigitalTwinsRouter } from '../../azure-data-plane/src/digital-twins-router.mjs';
import { EdgeRouter } from '../../azure-data-plane/src/edge-router.mjs';
import { createIotHubRouter } from '../../azure-data-plane/src/iot-hub-router.mjs';
import { createSearchRouter } from '../../azure-data-plane/src/search-router.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

async function caller(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return async (path, headers) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers });
    return { status: response.status, text: await response.text() };
  };
}

test('Front Door applies the protocol and host that the client used behind a chain of proxies', async t => {
  const origins = [];
  const router = new EdgeRouter({ resolveOrigin: origin => { origins.push(origin.protocol); return null; } });
  router.registerEndpoint({ endpointName: 'shop', hostName: 'shop.azurefd.net', kind: 'frontdoor', proxyMode: 'http-forward', isHttpAllowed: false,
    origins: [{ name: 'origin', hostName: '127.0.0.1', httpPort: 1, httpsPort: 1 }] });
  const call = await caller(t, router.handler());
  const host = { 'x-forwarded-host': 'shop.azurefd.net, inner.example' };
  await call('/', { ...host, 'x-forwarded-proto': 'https, http' });
  assert.deepEqual(origins, ['https']);
  const refused = await call('/', { ...host, 'x-forwarded-proto': 'http, https' });
  assert.equal(refused.status, 403);
  assert.match(refused.text, /ProtocolNotAllowed/);
});

test('data services find the resource by the first forwarded host', async t => {
  const seen = [], find = host => { seen.push(host); return null; };
  const twins = createDigitalTwinsRouter(), search = createSearchRouter(), hub = createIotHubRouter(), clusters = createAksClusterManager();
  twins.instanceForHost = search.serviceForHost = hub.hubForHost = find;
  clusters.clustersByHost = { get: find };
  for (const [router, version] of [[twins, '2023-10-31'], [search, '2024-07-01'], [hub, '2021-04-12'], [clusters]]) {
    const call = await caller(t, router.handler());
    await call(`/?api-version=${version}`, { 'x-forwarded-host': 'first.example, second.example', authorization: 'Bearer local', 'api-key': 'local' });
  }
  assert.deepEqual(seen, Array(4).fill('first.example'));

  const store = new ResourceStore();
  store.resources.set('workspace', { id: '/workspace', type: 'Microsoft.Databricks/workspaces', properties: { workspaceUrl: 'adb-1.1.azuredatabricks.net' } });
  const workspace = await caller(t, createDatabricksWorkspaceService({ store }).handle);
  const answer = await workspace('/api/2.0/clusters/list', { 'x-forwarded-host': 'adb-1.1.azuredatabricks.net, second.example' });
  assert.doesNotMatch(answer.text, /No Azure Databricks workspace/);
});
