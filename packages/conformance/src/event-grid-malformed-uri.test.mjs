import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { EventGridRouter } from '../../azure-data-plane/src/event-grid-router.mjs';

test('Event Grid router returns 400 on malformed percent-encoding in topic inspection path', async t => {
  const router = new EventGridRouter();
  const server = createServer(router.handler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const res = await fetch(`http://127.0.0.1:${server.address().port}/_globalstack/event-grid/topics/%E0%A4%A/events`);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'InvalidRequest');
});
