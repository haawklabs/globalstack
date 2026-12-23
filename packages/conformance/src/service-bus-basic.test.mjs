import assert from 'node:assert/strict';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { validateBasicMessaging } from '../../azure-control-plane/src/service-bus-basic.mjs';

const queue = properties => validateBasicMessaging('Microsoft.ServiceBus/namespaces/queues', properties);

test('Basic queue time limits distinguish malformed, zero and excessive intervals', () => {
  for (const [field, accepted, excessive] of [
    ['lockDuration', ['PT1S', 'PT300S', 'PT5M'], 'PT301S'],
    ['defaultMessageTimeToLive', ['PT1S', 'P14D', 'PT336H'], 'P14DT1S'],
  ]) {
    for (const value of accepted) assert.equal(queue({ [field]: value }), null);
    for (const value of ['invalid', 'P', 'PT', 'P1DT']) {
      assert.equal(queue({ [field]: value }).body.error.code, 'RequestJsonDeserializationFailure');
    }
    assert.equal(queue({ [field]: 'PT0S' }).body.error.code, 'InvalidResourceDefinitionBadRequest');
    assert.equal(queue({ [field]: excessive }).body.error.code, 'MessagingGatewayBadRequest');
  }
});

test('Basic queues support partitioning but reject advanced messaging features', () => {
  assert.equal(queue({ enablePartitioning: true, maxSizeInMegabytes: 5120, status: 'SendDisabled' }), null);
  assert.equal(queue({ maxDeliveryCount: 0 }).body.error.code, 'InvalidResourceDefinitionBadRequest');
  assert.equal(queue({ status: 'invalid' }).body.error.code, 'RequestJsonDeserializationFailure');
  for (const properties of [{ requiresSession: true }, { requiresDuplicateDetection: true }, { enableExpress: true },
    { autoDeleteOnIdle: 'PT5M' }, { forwardTo: 'target' }, { forwardDeadLetteredMessagesTo: 'target' },
    { maxSizeInMegabytes: 1536 }, { maxSizeInMegabytes: 6144 }]) {
    assert.equal(queue(properties).body.error.code, 'MessagingGatewayBadRequest');
  }
  assert.equal(validateBasicMessaging('Microsoft.ServiceBus/namespaces/topics').status, 400);
});

test('queue validation uses the parent tier and leaves the prior state intact', async t => {
  const subscriptionId = '00000000-0000-0000-0000-000000000000';
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, 'messaging', { location: 'westus2' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  for (const tier of ['Basic', 'Standard']) {
    const typePath = 'namespaces/messages-' + tier;
    store.putResource({ subscriptionId, resourceGroupName: 'messaging', providerNamespace: 'Microsoft.ServiceBus',
      typePath, createSequence: null, apiVersion: '2024-01-01', capability: capabilityForResourceType('Microsoft.ServiceBus/namespaces'),
      body: { location: 'westus2', sku: { name: tier, tier }, properties: {} } });
    const path = `/subscriptions/${subscriptionId}/resourceGroups/messaging/providers/Microsoft.ServiceBus/${typePath}/queues/orders`;
    const send = properties => fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=2024-01-01`, {
      method: properties ? 'PUT' : 'GET', headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      body: properties && JSON.stringify({ properties }),
    });
    const create = await send({ lockDuration: 'PT2M' });
    assert.equal(create.status, 200);
    if (tier === 'Basic') {
      const rejected = await send({ lockDuration: 'PT301S' });
      assert.equal(rejected.status, 400);
      assert.equal((await rejected.json()).error.code, 'MessagingGatewayBadRequest');
      assert.equal((await (await send()).json()).properties.lockDuration, 'PT2M');
    }
    assert.equal((await send({ defaultMessageTimeToLive: 'P15D' })).status, tier === 'Basic' ? 400 : 200);
  }
});
