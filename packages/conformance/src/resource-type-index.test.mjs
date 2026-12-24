import assert from 'node:assert/strict';
import test from 'node:test';
import { GroupInventory, TypedInventory } from '../../core/src/group-inventory.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const subscriptionId = '00000000-0000-0000-0000-000000000000';
const route = (group, typePath, providerNamespace = 'Microsoft.Network') => ({ subscriptionId, resourceGroupName: group, providerNamespace, typePath });

function fill(store) {
  for (const group of ['one', 'two']) {
    store.putResourceGroup(subscriptionId, group, { location: 'westus2' });
    for (let index = 0; index < 5; index++) {
      store.putResource({ ...route(group, `publicIPAddresses/ip${index}`), apiVersion: '2023-09-01', capability: { primaryModes: ['test'] }, body: { location: 'westus2', properties: {} } });
      store.putResource({ ...route(group, `routeTables/table${index}`), apiVersion: '2023-09-01', capability: { primaryModes: ['test'] }, body: { location: 'westus2', properties: {} } });
    }
  }
}

for (const [name, options] of [['plain', {}], ['grouped', { indexGroups: true }], ['automatic', { indexGroups: 'auto' }]]) {
  test(`type lookups on a ${name} store match a full scan and do not perform one`, () => {
    const store = new ResourceStore(options);
    fill(store);
    const all = [...store.resources.values()];
    const names = list => list.map(resource => resource.id);
    const expectedGroup = all.filter(resource => resource.type === 'Microsoft.Network/publicIPAddresses' && resource.id.toLowerCase().includes('/resourcegroups/one/'));
    const expectedSubscription = all.filter(resource => resource.type === 'Microsoft.Network/routeTables');

    let scans = 0;
    for (const method of ['values', 'entries', 'forEach', Symbol.iterator]) {
      const original = store.resources[method].bind(store.resources);
      store.resources[method] = (...args) => { scans++; return original(...args); };
    }
    assert.deepEqual(names(store.listResourcesByType(route('one', 'publicIPAddresses'))), names(expectedGroup));
    assert.deepEqual(names(store.listSubscriptionResourcesByType(subscriptionId, 'microsoft.network/ROUTETABLES')), names(expectedSubscription));
    assert.deepEqual(store.listResourcesByType(route('one', 'virtualNetworks')), []);
    assert.equal(scans, 0);

    store.deleteResource(route('one', 'publicIPAddresses/ip0'));
    assert.equal(store.listResourcesByType(route('one', 'publicIPAddresses')).length, 4);
    store.deleteResourceGroup(subscriptionId, 'one');
    assert.deepEqual(store.listResourcesByType(route('one', 'publicIPAddresses')), []);
    assert.equal(store.listSubscriptionResourcesByType(subscriptionId, 'Microsoft.Network/publicIPAddresses').length, 5);
  });
}

for (const Inventory of [TypedInventory, GroupInventory]) {
  test(`${Inventory.name} follows replacements, deletions and clear`, () => {
    const map = new Inventory();
    map.set('a', { id: 'a', type: 'X/one' });
    map.set('b', { id: 'b', type: 'x/ONE' });
    map.set('c', { id: 'c' });
    assert.deepEqual(map.ofType('x/one').map(record => record.id), ['a', 'b']);
    map.set('a', { id: 'a', type: 'X/two' });
    assert.deepEqual(map.ofType('X/one').map(record => record.id), ['b']);
    assert.deepEqual(map.ofType('X/two').map(record => record.id), ['a']);
    map.set('b', { id: 'b', type: 'X/ONE', updated: true });
    assert.deepEqual(map.ofType('x/one'), [{ id: 'b', type: 'X/ONE', updated: true }]);
    assert.equal(map.delete('b'), true);
    assert.equal(map.delete('b'), false);
    assert.deepEqual(map.ofType('X/one'), []);
    assert.equal(map.size, 2);
    map.clear();
    assert.deepEqual(map.ofType('X/two'), []);
    assert.equal(map instanceof Map, true);
  });
}
