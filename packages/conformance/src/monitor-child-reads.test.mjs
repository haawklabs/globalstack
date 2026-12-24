import assert from 'node:assert/strict';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';

test('missing topics and workspaces differ from unsupported children on existing resources', async t => {
  const store = new ResourceStore();
  const { subscriptionId } = store;
  store.putResourceGroup(subscriptionId, 'signals', { location: 'eastus' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/subscriptions/${subscriptionId}/resourceGroups/signals/providers/`;
  async function read(path, version) {
    const response = await fetch(base + path + '?api-version=' + version, {
      headers: { authorization: 'Bearer globalstack-local-token' },
    });
    const body = await response.json();
    return [response.status, body.error?.code ?? body.value];
  }

  const topic = 'Microsoft.EventGrid/topics', workspace = 'Microsoft.OperationalInsights/workspaces';
  for (const [type, version, children] of [
    [topic, '2025-02-15', ['eventSubscriptions', 'privateEndpointConnections', 'privateLinkResources']],
    [workspace, '2025-02-01', ['features', 'savedSearches']],
  ]) {
    for (const child of children) {
      const path = type + '/missing/' + child;
      assert.deepEqual(await read(path, version), [404, 'ResourceNotFound'], path);
      assert.deepEqual(await read(path.toLowerCase() + '/default', version), [404, 'ResourceNotFound'], path);
    }
    const [providerNamespace, kind] = type.split('/');
    store.putResource({ subscriptionId, resourceGroupName: 'signals', providerNamespace, typePath: kind + '/present',
      apiVersion: version, capability: capabilityForResourceType(type), body: { location: 'eastus', properties: {} } });
  }
  assert.deepEqual(await read(workspace + '/missing/tables', '2025-02-01'), [404, 'ParentResourceNotFound']);
  assert.deepEqual(await read(workspace + '/present/savedSearches', '2025-02-01'), [200, []]);
  assert.deepEqual(await read(topic + '/present/eventSubscriptions', '2025-02-15'), [501, 'GlobalStackResourceTypeNotEmulated']);
});

test('topic and workspace child GETs report ResourceGroupNotFound when the resource group is absent', async t => {
  const store = new ResourceStore();
  const { subscriptionId } = store;
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/subscriptions/${subscriptionId}/resourceGroups/absent/providers/Microsoft.EventGrid/topics/missing/eventSubscriptions?api-version=2025-02-15`;
  const response = await fetch(url, { headers: { authorization: 'Bearer globalstack-local-token' } });
  const body = await response.json();
  assert.equal(response.status, 404);
  assert.equal(body.error.code, 'ResourceGroupNotFound');
});
