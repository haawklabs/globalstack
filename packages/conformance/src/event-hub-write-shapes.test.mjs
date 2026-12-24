import assert from 'node:assert/strict';
import { test } from 'node:test';
import { standardEventHubWrite } from '../../azure-control-plane/src/event-hub-write.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const malformed = [null, [], 'hub', 5, true, { properties: 'abc' }, { properties: [8] }, { properties: 8 }, { properties: true }];

test('a Standard event hub write with a malformed body is a deserialization error', () => {
  for (const body of malformed) {
    const result = standardEventHubWrite(body);
    assert.equal(result.status, 400, JSON.stringify(body));
    assert.equal(result.body.error.code, 'RequestJsonDeserializationFailure', JSON.stringify(body));
  }
  assert.deepEqual(standardEventHubWrite({ properties: null }).body.properties, { partitionCount: 4, messageRetentionInDays: 7 });
  assert.deepEqual(standardEventHubWrite({}).body.properties, { partitionCount: 4, messageRetentionInDays: 7 });
  assert.deepEqual(standardEventHubWrite({ properties: { partitionCount: 2 } }).body.properties, { partitionCount: 2, messageRetentionInDays: 7 });
});

test('a Standard event hub PUT with a malformed body returns 400 and stores nothing', async t => {
  const store = new ResourceStore();
  store.putResourceGroup(store.subscriptionId, 'hubs', { location: 'westus2' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const namespace = `/subscriptions/${store.subscriptionId}/resourceGroups/hubs/providers/Microsoft.EventHub/namespaces/shape-namespace`;
  const call = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=2024-01-01`, {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await call('PUT', namespace, { location: 'westus2', sku: { name: 'Standard' } })).status, 201);
  for (const body of [null, [], { properties: 'abc' }, { properties: [8] }, { properties: 8 }, { properties: true }]) {
    const result = await call('PUT', `${namespace}/eventhubs/broken`, body);
    assert.equal(result.status, 400, JSON.stringify(body));
    assert.equal(result.body.error.code, 'RequestJsonDeserializationFailure', JSON.stringify(body));
  }
  assert.equal((await call('GET', `${namespace}/eventhubs/broken`)).status, 404);
  const created = await call('PUT', `${namespace}/eventhubs/steady`, { properties: { partitionCount: 2 } });
  assert.ok(created.status < 300, JSON.stringify(created.body));
  assert.equal(created.body.properties.partitionCount, 2);
});
