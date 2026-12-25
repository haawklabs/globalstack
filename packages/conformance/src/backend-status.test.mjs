import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import net from 'node:net';
import { forwardBackend } from '../../azure-data-plane/src/backend-proxy.mjs';
import { EdgeRouter } from '../../azure-data-plane/src/edge-router.mjs';
import { relayHead } from '../../core/src/relay-head.mjs';

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  return server.address().port;
}

// A backend that answers every request with the given status line, or with the whole given response.
const backend = (t, statusLine, raw = `HTTP/1.1 ${statusLine}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`) => listen(t, net.createServer(socket => {
  socket.on('error', () => {});
  socket.once('data', () => socket.end(raw));
}));

const get = async (port, host, method = 'GET') => {
  const response = await fetch(`http://127.0.0.1:${port}/x`, { method, headers: { 'x-host': host } });
  return { status: response.status, body: await response.text() };
};

test('a head Node refuses is reported, nothing is sent, and any other failure is thrown', async t => {
  const outcomes = [];
  const port = await listen(t, createServer((req, res) => {
    for (const [status, headers] of [[99, {}], [101, {}], [1000, {}], [204, { trailer: 'x' }], [200, { 'bad name': 'x' }], [200, { 'x-a': 'b\u0001' }]])
      outcomes.push(relayHead(res, status, headers) || res.headersSent);
    assert.throws(() => relayHead({ writeHead() { throw new TypeError('a defect'); } }, 200, {}), TypeError);
    outcomes.push(relayHead(res, 299, { 'x-kept': 'yes' }));
    res.end();
  }));
  const response = await fetch(`http://127.0.0.1:${port}/`);
  assert.deepEqual([response.status, response.headers.get('x-kept')], [299, 'yes']);
  assert.deepEqual(outcomes, [false, false, false, false, false, false, true]);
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

test('an origin that fails after the edge router has answered for it is not answered twice', async t => {
  const router = new EdgeRouter({});
  // Bytes after a complete response are a parse error on the origin connection, which arrives after the answer.
  const cases = { late: 'HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\nextra bytes', cut: 'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial' };
  for (const [name, raw] of Object.entries(cases)) router.registerEndpoint({ endpointName: name, hostName: `${name}.azurefd.net`, kind: 'frontdoor', proxyMode: 'http-forward',
    origins: [{ name: 'origin', hostName: '127.0.0.1', httpPort: await backend(t, '', raw) }] });
  const handler = router.handler();
  const failures = [];
  process.on('uncaughtException', failures.push.bind(failures));
  t.after(() => process.removeAllListeners('uncaughtException'));
  const port = await listen(t, createServer((req, res) => { req.headers.host = `${req.headers['x-host']}.azurefd.net`; return handler(req, res); }));
  assert.equal((await get(port, 'late')).status, 502);
  assert.equal((await get(port, 'late', 'HEAD')).status, 502);
  await assert.rejects(get(port, 'cut'));
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(failures.map(error => error.code), []);
});
