import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { EventHubsRouter } from '../../azure-data-plane/src/event-hubs-router.mjs';

test('Event Hubs router returns 400 on malformed percent-encoding', async t => {
  const router = new EventHubsRouter();
  const server = createServer(router.handler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const res = await fetch(`http://127.0.0.1:${server.address().port}/_globalstack/event-hubs/namespaces/%E0%A4%A/eventhubs/orders`);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'InvalidRequest');
});
