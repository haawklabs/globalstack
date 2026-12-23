import assert from 'node:assert/strict';
import test from 'node:test';
import { episodeIdentity } from '../../../apps/emulator/episode-identity.mjs';

function response() {
  return {
    destroy() { this.destroyed = true; },
    writeHead(status) { this.status = status; },
    end(body) { this.body = body; },
  };
}

test('concurrent handlers share one service and disposal drains an unfinished start', async () => {
  let starts = 0, disposed = 0, deliveries = 0, release;
  const identity = episodeIdentity(async () => {
    starts++;
    await new Promise(resolve => { release = resolve; });
    return { dispose() { disposed++; } };
  });
  const handler = identity.handler(() => () => { deliveries++; });
  assert.equal(starts, 0);
  const clients = Array.from({ length: 12 }, response);
  const requests = clients.map(res => handler({}, res));
  await Promise.resolve();
  assert.equal(starts, 1);
  const closing = identity.dispose();
  release();
  await Promise.all([...requests, closing]);
  assert.ok(clients.every(res => res.destroyed));
  const late = response();
  await handler({}, late);
  assert.ok(late.destroyed);
  await identity.dispose();
  assert.deepEqual({ starts, disposed, deliveries }, { starts: 1, disposed: 1, deliveries: 0 });
});

test('failed initialization returns no credentials and the next request can retry', async () => {
  let attempts = 0;
  const identity = episodeIdentity(async () => {
    if (++attempts === 1) throw new Error('sensitive detail');
    return { dispose() {} };
  });
  const handler = identity.handler(() => (req, res) => res.end('ready'));
  const first = response(), second = response();
  await Promise.all([handler({}, first), handler({}, second)]);
  for (const res of [first, second]) {
    assert.equal(res.status, 500);
    assert.equal(res.body, '{"error":"Internal error"}');
  }
  const retry = response();
  await handler({}, retry);
  assert.equal(retry.body, 'ready');
  assert.equal(attempts, 2);
  await identity.dispose();
});

test('a disconnected client cannot trigger work when another request finishes initialization', async () => {
  let starts = 0, deliveries = 0;
  const identity = episodeIdentity(async () => { starts++; return { dispose() {} }; });
  const handler = identity.handler(() => (req, res) => { deliveries++; res.end('ready'); });
  const client = response(), peer = response();
  const pending = handler({}, client);
  client.destroy();
  await Promise.all([pending, handler({}, peer)]);
  assert.equal(peer.body, 'ready');
  assert.deepEqual({ starts, deliveries }, { starts: 1, deliveries: 1 });
  await identity.dispose();
});
