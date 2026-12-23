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

function largeStore(size) {
  const store = new ResourceStore({ indexGroups: 'auto' });
  for (let i = 0; i < size; i++) {
    store.putResource({ subscriptionId: store.subscriptionId, resourceGroupName: 'g' + i,
      providerNamespace: 'Microsoft.Network', typePath: 'networkSecurityGroups/first', capability: { primaryModes: ['test'] } });
  }
  return store;
}

test('auto waits for both size and demand and starts cold again on restore', () => {
  const small = largeStore(1023);
  const prefix = '/subscriptions/' + small.subscriptionId + '/resourcegroups/g0/providers/';
  for (let i = 0; i < 5; i++) assert.equal(small.resources.groupKeys(prefix), null);
  const store = largeStore(1024);
  const snapshot = serializeState(store);
  for (let i = 0; i < 2; i++) {
    assert.equal(store.resources.groupKeys(prefix), null);
    const first = store.listResources(store.subscriptionId, 'G0');
    assert.equal(first.length, 1);
    assert.deepEqual(store.resources.groupKeys(prefix), [first[0].id.toLowerCase()]);
    store.deleteResourceGroup(store.subscriptionId, 'g0');
    assert.deepEqual(store.listResources(store.subscriptionId, 'G0'), []);
    restoreState(store, snapshot);
  }
});

test('auto keeps scanning if a mutable ID changed before promotion', () => {
  const store = largeStore(1024);
  const record = store.resources.values().next().value;
  record.id = record.id.replace('/g0/', '/changed/');
  for (let i = 0; i < 4; i++) assert.equal(store.listResources(store.subscriptionId, 'changed').length, 1);
  record.id = record.id.replace('/changed/', '/another/');
  assert.equal(store.listResources(store.subscriptionId, 'another').length, 1);
});

test('auto never exposes partial membership across writes, deletions or restore', () => {
  const store = largeStore(4097);
  const map = store.resources;
  const prefix = '/subscriptions/' + store.subscriptionId + '/resourcegroups/g0/providers/';
  const key = map.keys().next().value;
  const snapshot = serializeState(store);
  for (let i = 0; i < 3; i++) assert.equal(map.groupKeys(prefix), null);
  map.setOwned(key, { ...map.get(key) });
  assert.equal(map.groupKeys(prefix), null);
  map.delete(key);
  assert.equal(map.groupKeys(prefix), null);
  assert.equal(map.groupKeys(prefix), null);
  assert.deepEqual(map.groupKeys(prefix), []);
  restoreState(store, snapshot);
  for (let i = 0; i < 3; i++) assert.equal(map.groupKeys(prefix), null);
  restoreState(store, snapshot);
  for (let i = 0; i < 4; i++) assert.equal(map.groupKeys(prefix), null);
  assert.deepEqual(map.groupKeys(prefix), [key]);
  restoreState(store, snapshot);
  for (let i = 0; i < 3; i++) assert.equal(map.groupKeys(prefix), null);
  map.set(key, { ...map.get(key) });
  for (let i = 0; i < 5; i++) assert.equal(map.groupKeys(prefix), null);
});
