import assert from 'node:assert/strict';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';

test('indexed group reads and deletes avoid whole-store traversal even after restore', () => {
  const store = new ResourceStore({ indexGroups: true });
  const subscriptionId = store.subscriptionId;
  const route = { subscriptionId, resourceGroupName: 'blue', providerNamespace: 'Microsoft.Network',
    typePath: 'networkSecurityGroups', capability: { primaryModes: ['test'] } };
  for (const resourceGroupName of ['blue', 'green']) {
    store.putResource({ ...route, resourceGroupName, typePath: route.typePath + '/first' });
  }
  restoreState(store, serializeState(store));
  store.resources.values = store.resources.keys = () => assert.fail('scanned all resources');
  assert.equal(store.listResources(subscriptionId, 'BLUE').length, 1);
  assert.equal(store.listResourcesByType(route).length, 1);
  store.deleteResourceGroup(subscriptionId, 'blue');
  assert.equal(store.listResources(subscriptionId, 'blue').length, 0);
  assert.equal(store.listResources(subscriptionId, 'green').length, 1);
});
