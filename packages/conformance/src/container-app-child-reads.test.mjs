import assert from 'node:assert/strict';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';

test('Container Apps child reads identify the absent app within its own resource group', async t => {
  const store = new ResourceStore();
  const { subscriptionId } = store;
  for (const group of ['blue', 'green']) store.putResourceGroup(subscriptionId, group, { location: 'eastus' });
  store.putResource({ subscriptionId, resourceGroupName: 'blue', providerNamespace: 'Microsoft.App',
    typePath: 'containerApps/orders', createSequence: ['Creating', 'Succeeded'], body: { location: 'eastus', properties: {} },
    apiVersion: '2024-03-01', capability: capabilityForResourceType('Microsoft.App/containerApps') });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/subscriptions/' + subscriptionId + '/resourceGroups/';
  async function read(group, path, version = '2024-03-01') {
    const response = await fetch(base + group + '/providers/Microsoft.App/containerApps/orders/' + path +
      '?api-version=' + version, { headers: { authorization: 'Bearer globalstack-local-token' } });
    const body = await response.json();
    return [response.status, body.error?.code ?? body.value];
  }
  for (const version of ['2024-03-01', '2025-01-01']) {
    for (const path of ['revisions', 'revisions/r1', 'revisions/r1/replicas', 'revisions/r1/replicas/worker',
      'authConfigs', 'authConfigs/current', 'authConfigs/other', 'sourcecontrols', 'sourcecontrols/current', 'REVISIONS']) {
      assert.deepEqual(await read('green', path, version), [404, 'ResourceNotFound'], path);
    }
    assert.deepEqual(await read('absent', 'revisions', version), [404, 'ResourceGroupNotFound']);
    assert.deepEqual(await read('blue', 'revisions', version), [501, 'GlobalStackResourceTypeNotEmulated']);
    assert.deepEqual(await read('green', 'revisions/r1/unknown', version), [501, 'GlobalStackResourceTypeNotEmulated']);
  }
  const app = store.getResource({ subscriptionId, resourceGroupName: 'blue',
    providerNamespace: 'Microsoft.App', typePath: 'containerApps/orders' });
  assert.equal(app.properties.provisioningState, 'Creating');
  assert.deepEqual(await read('blue', 'authConfigs'), [200, []]);
});

test('Container Apps child reads outside observed API versions keep existing gap behavior', async t => {
  const store = new ResourceStore();
  const { subscriptionId } = store;
  store.putResourceGroup(subscriptionId, 'green', { location: 'eastus' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/subscriptions/${subscriptionId}/resourceGroups/green/providers/Microsoft.App/containerApps/orders/revisions?api-version=2023-05-01`;
  const response = await fetch(url, { headers: { authorization: 'Bearer globalstack-local-token' } });
  const body = await response.json();
  assert.equal(response.status, 501);
  assert.equal(body.error.code, 'GlobalStackResourceTypeNotEmulated');
});
