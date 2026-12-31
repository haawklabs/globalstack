import assert from 'node:assert/strict';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';

const subscriptionId = '00000000-0000-0000-0000-000000000000';
const resourceGroupName = 'queue-tests';
const scope = `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroupName}/providers/Microsoft.ServiceBus/namespaces`;

async function fixture(t) {
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, resourceGroupName, { location: 'westus2' });
  for (const tier of ['Basic', 'Standard']) {
    store.putResource({ subscriptionId, resourceGroupName, providerNamespace: 'Microsoft.ServiceBus',
      typePath: 'namespaces/sample-' + tier, apiVersion: '2024-01-01', createSequence: null,
      capability: capabilityForResourceType('Microsoft.ServiceBus/namespaces'),
      body: { location: 'westus2', sku: { name: tier, tier }, properties: {} } });
  }
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return async (method, path, properties) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${scope}/${path}?api-version=2024-01-01`, {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      body: properties && JSON.stringify({ properties }),
    });
    const text = await response.text();
    return { status: response.status, body: text && JSON.parse(text) };
  };
}

test('null messaging properties act like omitted values', async t => {
  const call = await fixture(t);
  const topic = 'sample-Standard/topics/orders';
  for (const path of ['sample-Standard/queues/orders', topic, topic + '/subscriptions/audit']) {
    const field = path === topic ? 'defaultMessageTimeToLive' : 'maxDeliveryCount';
    const empty = { status: null, [field]: null };
    assert.equal((await call('PUT', path, empty)).status, 200);
    assert.equal((await call('GET', path)).body.properties.status, 'Active');
    await call('PUT', path, { status: 'Disabled' });
    assert.equal((await call('PUT', path, empty)).body.properties.status, 'Disabled');
  }
});

const queue = 'sample-basic/queues/orders';

test('Basic queue defaults survive updates and reset on recreation', async t => {
  const call = await fixture(t);
  assert.equal((await call('GET', 'missing/queues/orders')).body.error.code, 'ParentResourceNotFound');
  assert.equal((await call('GET', queue)).body.error.code, 'EntityNotFound');
  assert.equal((await call('PUT', queue, { status: null, maxDeliveryCount: null, lockDuration: null })).status, 200);
  const defaults = { maxDeliveryCount: 10, maxSizeInMegabytes: 1024, lockDuration: 'PT1M',
    defaultMessageTimeToLive: 'P14D', deadLetteringOnMessageExpiration: false,
    requiresSession: false, enablePartitioning: false, status: 'Active' };
  const read = async () => (await call('GET', queue)).body.properties;
  const initial = await read();
  for (const [key, value] of Object.entries(defaults)) assert.equal(initial[key], value, key);
  assert.equal((await call('PUT', queue, { maxDeliveryCount: 3, lockDuration: 'PT2M' })).status, 200);
  assert.equal((await call('PUT', queue, { maxDeliveryCount: null })).status, 200);
  assert.equal((await read()).maxDeliveryCount, 3);
  assert.equal((await call('GET', 'sample-basic/queues')).body.value[0].properties.lockDuration, 'PT2M');
  assert.equal((await call('DELETE', queue)).status, 200);
  assert.equal((await call('GET', queue)).body.error.code, 'EntityNotFound');
  assert.equal((await call('PUT', queue, { maxDeliveryCount: 4 })).status, 200);
  assert.equal((await read()).lockDuration, 'PT1M');
  assert.equal((await read()).maxDeliveryCount, 4);
});
