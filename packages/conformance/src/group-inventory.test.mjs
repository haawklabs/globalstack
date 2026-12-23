import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';

const make = () => new ResourceStore({ indexGroups: true });
function put(store, subscriptionId, resourceGroupName, name, scopeId) {
  return store.putResource({ subscriptionId, resourceGroupName, providerNamespace: 'Microsoft.Network',
    typePath: 'networkSecurityGroups/' + name, scopeId, capability: { primaryModes: ['test'] },
    body: { location: 'eastus' } }).resource;
}

function verify(store) {
  for (const subscription of ['sub1', 'Sub2']) {
    for (const group of ['rg', 'Rg1', 'rG10']) {
      const prefix = ('/subscriptions/' + subscription + '/resourcegroups/' + group + '/providers/').toLowerCase();
      const expected = [...store.resources.values()].filter(r => r.id.toLowerCase().startsWith(prefix))
        .map(r => JSON.parse(JSON.stringify(r)));
      const typed = store.listResourcesByType({ subscriptionId: subscription, resourceGroupName: group,
        providerNamespace: 'Microsoft.Network', typePath: 'networkSecurityGroups' });
      assert.deepEqual(typed, expected.filter(r => !r.id.includes('/parents/')));
      const actual = store.listResources(subscription, group);
      assert.deepEqual(actual, expected);
      if (actual.length) {
        actual[0].properties.provisioningState = 'tampered';
        assert.deepEqual(store.listResources(subscription, group), expected);
      }
    }
  }
}

test('indexed inventory follows scan order through deterministic mutations and state replacement', () => {
  const store = make();
  let seed = 123;
  const choose = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
  let saved = structuredClone(serializeState(store));
  for (let i = 0; i < 500; i++) {
    const sub = ['Sub1', 'sub2'][choose(2)];
    const group = ['RG', 'rg1', 'RG10'][choose(3)];
    const name = 'nsg' + choose(5);
    const scope = '/subscriptions/' + sub + '/resourceGroups/' + group + '/providers/Example/parents/p';
    switch (choose(16)) {
      case 0: saved = structuredClone(serializeState(store)); break;
      case 1: restoreState(store, saved); break;
      case 2: store.deleteResourceGroup(sub, group); break;
      case 3: store.resources.clear(); break;
      case 4: store.resources.delete([...store.resources.keys()][0]); break;
      case 5: put(store, sub, group, name, scope); break;
      default: put(store, sub, group, name);
    }
    verify(store);
  }
});

test('raw writes, mutable aliases and mismatched snapshot keys retain scan semantics', () => {
  const store = make();
  const record = put(store, 'sub1', 'rg', 'a');
  const key = record.id.toLowerCase();
  store.resources.set(key, record);
  record.id = record.id.replace('/rg/', '/RG1/');
  verify(store);
  restoreState(store, serializeState(store));
  verify(store);
  store.resources.clear();
  put(store, 'sub1', 'rg', 'new');
  verify(store);
  assert.equal(make().listResources('sub1', 'rg').length, 0);
});

test('indexed HTTP inventory preserves authorization and page order after delete and recreate', async t => {
  const store = make();
  const sub = store.subscriptionId;
  store.putResourceGroup(sub, 'RG', { location: 'eastus' });
  const first = put(store, sub, 'RG', 'one');
  put(store, sub, 'rg', 'two');
  put(store, sub, 'rg', 'three');
  put(store, sub, 'rg', 'two');
  store.resources.delete(first.id.toLowerCase());
  put(store, sub, 'rg', 'one');
  const server = createArmServer({ store });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const path = '/subscriptions/' + sub + '/resourceGroups/Rg/resources?api-version=2021-04-01&$top=2';
  assert.equal((await fetch(origin + path)).status, 401);
  const read = async url => {
    const response = await fetch(url, { headers: { authorization: 'Bearer globalstack-local-token' }, redirect: 'error' });
    assert.equal(response.status, 200);
    return response.json();
  };
  const page = await read(origin + path);
  assert.deepEqual(page.value.map(r => r.name), ['two', 'three']);
  const next = new URL(page.nextLink);
  const last = await read(origin + next.pathname + next.search);
  assert.deepEqual(last.value.map(r => r.name), ['one']);
  assert.equal(last.nextLink, undefined);
});
