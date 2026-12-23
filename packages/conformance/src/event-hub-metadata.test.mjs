import assert from 'node:assert/strict';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';

const subscriptionId = '00000000-0000-0000-0000-000000000000';
const resourceGroupName = 'hub-tests';
const scope = `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroupName}/providers/Microsoft.EventHub/namespaces`;

async function fixture(t) {
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, resourceGroupName, { location: 'westus2' });
  const tier = 'Standard';
  store.putResource({ subscriptionId, resourceGroupName, providerNamespace: 'Microsoft.EventHub',
    typePath: 'namespaces/sample-' + tier, apiVersion: '2024-01-01', createSequence: null,
    capability: capabilityForResourceType('Microsoft.EventHub/namespaces'),
    body: { location: 'westus2', sku: { name: tier, tier }, properties: {} } });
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

test('consumer group metadata rejects overflow without replacing the previous value', async t => {
  const call = await fixture(t);
  const hub = 'sample-Standard/eventhubs/orders';
  const group = `${hub}/consumerGroups/audit`;
  assert.equal((await call('PUT', hub, { partitionCount: 2, messageRetentionInDays: 3 })).status, 200);
  const boundary = 'a'.repeat(1024);
  assert.equal((await call('PUT', group, { userMetadata: boundary })).status, 200);
  const rejected = await call('PUT', group, { userMetadata: boundary + 'b' });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error.code, 'InvalidResourceDefinitionBadRequest');
  assert.equal((await call('GET', group)).body.properties.userMetadata, boundary);
  assert.equal((await call('PUT', group, { userMetadata: '' })).status, 200);
  assert.equal((await call('GET', group)).body.properties.userMetadata, undefined);
});
