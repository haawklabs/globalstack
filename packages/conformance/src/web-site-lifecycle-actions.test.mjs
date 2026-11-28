import assert from 'node:assert/strict';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';

test('Function app restart, stop and start drive the runtime hooks and keep the resource', async t => {
  const store = new ResourceStore(), calls = [];
  const subscription = '00000000-0000-0000-0000-000000000000';
  store.putResourceGroup(subscription, 'g', { location: 'swedencentral' });
  const id = `/subscriptions/${subscription}/resourceGroups/g/providers/Microsoft.Web/sites/app1`;
  store.resources.set(id.toLowerCase(), { id, name: 'app1', type: 'Microsoft.Web/sites', location: 'swedencentral', kind: 'functionapp', properties: { state: 'Running' } });
  const server = createArmServer({ store, onResourcePut: event => calls.push(['put', event.resource.name]), onResourceDelete: async event => { calls.push(['delete', event.resource.name]); } });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => server.close(done)));
  const post = action => fetch(`http://127.0.0.1:${server.address().port}${id}/${action}?api-version=2024-11-01`, { method: 'POST', headers: { authorization: 'Bearer globalstack-local-token' } });

  assert.equal((await post('restart')).status, 200);
  assert.deepEqual(calls.splice(0), [['delete', 'app1'], ['put', 'app1']]);
  assert.equal((await post('stop')).status, 200);
  assert.deepEqual(calls.splice(0), [['delete', 'app1']]);
  assert.equal(store.resources.get(id.toLowerCase()).properties.state, 'Stopped');
  assert.equal(store.getResource({ subscriptionId: subscription, resourceGroupName: 'g', providerNamespace: 'Microsoft.Web', typePath: 'sites/app1' }).properties.state, 'Stopped');
  assert.equal((await post('stop')).status, 200);
  assert.deepEqual(calls.splice(0), []);
  assert.equal((await post('start')).status, 200);
  assert.deepEqual(calls.splice(0), [['put', 'app1']]);
  assert.equal(store.resources.get(id.toLowerCase()).properties.state, 'Running');
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}${id.replace('app1', 'missing')}/restart?api-version=2024-11-01`, { method: 'POST', headers: { authorization: 'Bearer globalstack-local-token' } })).status, 404);
});

test('Container app stop and start drive the runtime hooks and report runningStatus', async t => {
  const store = new ResourceStore(), calls = [];
  const subscription = '00000000-0000-0000-0000-000000000000';
  store.putResourceGroup(subscription, 'g', { location: 'swedencentral' });
  const id = `/subscriptions/${subscription}/resourceGroups/g/providers/Microsoft.App/containerApps/orders`;
  store.resources.set(id.toLowerCase(), { id, name: 'orders', type: 'Microsoft.App/containerApps', location: 'swedencentral', properties: { provisioningState: 'Succeeded', runningStatus: 'Running' } });
  const server = createArmServer({ store, onResourcePut: event => calls.push(['put', event.resource.name]), onResourceDelete: async event => { calls.push(['delete', event.resource.name]); } });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => server.close(done)));
  const post = (action, target = id) => fetch(`http://127.0.0.1:${server.address().port}${target}/${action}?api-version=2025-01-01`, { method: 'POST', headers: { authorization: 'Bearer globalstack-local-token' } });

  assert.equal((await post('stop')).status, 200);
  assert.deepEqual(calls.splice(0), [['delete', 'orders']]);
  assert.equal(store.resources.get(id.toLowerCase()).properties.runningStatus, 'Stopped');
  assert.equal((await post('stop')).status, 200);
  assert.deepEqual(calls.splice(0), []);
  assert.equal((await post('start')).status, 200);
  assert.deepEqual(calls.splice(0), [['put', 'orders']]);
  assert.equal(store.resources.get(id.toLowerCase()).properties.runningStatus, 'Running');
  assert.equal((await post('start')).status, 200);
  assert.deepEqual(calls.splice(0), []);
  assert.equal((await post('stop', id.replace('orders', 'missing'))).status, 404);
});
