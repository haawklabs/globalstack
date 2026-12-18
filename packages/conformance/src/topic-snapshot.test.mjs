import assert from 'node:assert/strict';
import test from 'node:test';
import { createEventGridRouter } from '../../azure-data-plane/src/event-grid-router.mjs';

const topic = { topicName: 'orders', key1: 'local', resourceId: '/topics/orders' };
async function publish(router, duringBody = () => {}) {
  let status;
  const req = {
    method: 'POST', url: '/api/events?api-version=2018-01-01',
    headers: { host: 'orders.eastus-1.eventgrid.azure.net', 'aeg-sas-key': 'local' },
    async *[Symbol.asyncIterator]() {
      duringBody();
      yield JSON.stringify([{ id: 'first', subject: 'x', eventType: 'created',
        eventTime: '2026-01-01T00:00:00Z', dataVersion: '1', data: {} }]);
    },
  };
  await router.handler()(req, { writeHead(code) { status = code; }, end() {} });
  return status;
}

test('a deleted topic cannot donate history or an unfinished publish to its replacement', async () => {
  const router = createEventGridRouter();
  const replace = () => {
    router.unregisterTopic('ORDERS');
    router.registerTopic(topic);
  };
  router.registerTopic(topic);
  assert.equal(await publish(router), 200);
  replace();
  assert.deepEqual(router.publishedEvents('orders'), []);
  assert.equal(await publish(router, replace), 404);
  assert.deepEqual(router.publishedEvents('orders'), []);
});

test('restore retains published history without sending a second notification', async () => {
  const source = createEventGridRouter();
  source.registerTopic(topic);
  await publish(source);
  const saved = structuredClone(source.captureSnapshot());
  const target = createEventGridRouter();
  target.registerTopic({ ...topic, resourceId: '/elsewhere/orders' });
  assert.throws(() => target.restoreSnapshot(saved), /topic/);
  target.unregisterTopic('orders');
  target.registerTopic(topic);
  target.registerSubscription({ topicName: 'orders', subscriptionName: 'func', destination: { endpointType: 'AzureFunction' } });
  target.deliverToFunction = () => assert.fail('unexpected redelivery');
  for (let i = 0; i < 2; i++) {
    target.restoreSnapshot(saved);
    assert.deepEqual(target.publishedEvents('orders'), source.publishedEvents('orders'));
    target.events.get('orders').pop();
  }
});
