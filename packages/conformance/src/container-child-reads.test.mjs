import assert from 'node:assert/strict';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

async function fixture(t, resource, version) {
  const store = new ResourceStore();
  store.putResourceGroup(store.subscriptionId, 'containers', { location: 'eastus' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/subscriptions/${store.subscriptionId}` +
    `/resourceGroups/containers/providers/${resource}`;
  return async (path, body) => {
    const response = await fetch(`${base}${path}?api-version=${version}`, {
      method: body ? 'PUT' : 'GET',
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    const result = text && JSON.parse(text);
    return [response.status, result?.error?.code ?? result?.value];
  };
}

test('AKS reports an absent cluster separately from an absent pool on an existing cluster', async t => {
  const call = await fixture(t, 'Microsoft.ContainerService/managedClusters/orders', '2025-01-01');
  const profile = '/agentPools/workers/upgradeProfiles/default';
  for (const path of ['/agentPools', '/agentPools/workers', '/maintenanceConfigurations', profile]) {
    assert.deepEqual(await call(path), [404, 'ResourceNotFound'], path);
  }
  const [status] = await call('', {
    location: 'eastus', identity: { type: 'SystemAssigned' },
    properties: { dnsPrefix: 'orders', agentPoolProfiles: [
      { name: 'systempool', mode: 'System', count: 2, vmSize: 'Standard_DS2_v2', osType: 'Linux' },
    ] },
  });
  assert.ok([201, 202].includes(status));
  assert.equal((await call('/agentPools'))[0], 200);
  assert.deepEqual(await call(profile), [404, 'ParentResourceNotFound']);
});

test('registry replication and webhook items have different missing registry errors from their lists', async t => {
  const call = await fixture(t, 'Microsoft.ContainerRegistry/registries/orders', '2025-04-01');
  for (const collection of ['/replications', '/webhooks']) {
    assert.deepEqual(await call(collection), [404, 'ParentResourceNotFound']);
    assert.deepEqual(await call(`${collection}/eastus`), [404, 'ResourceNotFound']);
  }
  assert.deepEqual(await call('/scopeMaps/readers'), [404, 'ParentResourceNotFound']);
});
