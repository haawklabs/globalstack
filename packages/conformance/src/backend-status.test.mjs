import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import net from 'node:net';
import { forwardBackend } from '../../azure-data-plane/src/backend-proxy.mjs';
import { EdgeRouter } from '../../azure-data-plane/src/edge-router.mjs';
import { relayableStatus } from '../../core/src/relay-status.mjs';

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  return server.address().port;
}

// A backend that answers every request with the given status line.
const backend = (t, statusLine) => listen(t, net.createServer(socket => {
  socket.on('error', () => {});
  socket.once('data', () => socket.end(`HTTP/1.1 ${statusLine}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`));
}));

const get = async (port, host) => {
  const response = await fetch(`http://127.0.0.1:${port}/x`, { headers: { 'x-host': host } });
  return { status: response.status, body: await response.text() };
};

test('a status is relayable when Node can write it', () => {
  assert.deepEqual([100, 200, 599, 999].map(relayableStatus), [true, true, true, true]);
  assert.deepEqual([99, 0, 1000, undefined, null, 200.5, '200'].map(relayableStatus), [false, false, false, false, false, false, false]);
});

test('a backend status that cannot be relayed is answered with 502 and the next request is served', async t => {
  const odd = await backend(t, '099 Odd');
  const fine = await backend(t, '200 OK');
  const failures = [];
  const port = await listen(t, createServer((req, res) => {
    forwardBackend(req, res, new URL(`http://127.0.0.1:${req.headers['x-host'] === 'odd' ? odd : fine}/x`)).catch(error => failures.push(error.message));
  }));
  const refused = await get(port, 'odd');
  assert.equal(refused.status, 502);
  assert.equal(JSON.parse(refused.body).error.code, 'BackendResponseInvalid');
  assert.deepEqual(await get(port, 'fine'), { status: 200, body: 'ok' });
  assert.deepEqual(failures, []);
});

test('an origin status that cannot be relayed is answered with 502 by the edge router', async t => {
  const hops = [];
  const router = new EdgeRouter({ flow: { begin: () => 'hop-1', record: hop => hops.push(hop) } });
  router.registerEndpoint({ endpointName: 'shop', hostName: 'shop.azurefd.net', kind: 'frontdoor', proxyMode: 'http-forward',
    origins: [{ name: 'origin', hostName: '127.0.0.1', httpPort: await backend(t, '099 Odd') }] });
  const handler = router.handler();
  const port = await listen(t, createServer((req, res) => { req.headers.host = 'shop.azurefd.net'; return handler(req, res); }));
  const refused = await get(port, 'odd');
  assert.equal(refused.status, 502);
  assert.equal(JSON.parse(refused.body).error.code, 'OriginResponseInvalid');
  assert.deepEqual(hops.filter(hop => hop.kind === 'edge-origin').map(hop => hop.status), [502]);
});
