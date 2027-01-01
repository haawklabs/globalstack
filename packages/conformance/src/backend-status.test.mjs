import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import net from 'node:net';
import { forwardBackend } from '../../azure-data-plane/src/backend-proxy.mjs';
import { AksClusterManager } from '../../azure-data-plane/src/aks-cluster-manager.mjs';
import { createFlowRecorder } from '../../azure-data-plane/src/flow-recorder.mjs';
import { EdgeRouter } from '../../azure-data-plane/src/edge-router.mjs';
import { relayHead } from '../../core/src/relay-head.mjs';

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  return server.address().port;
}

// A backend that answers every request with the given status line, or with the whole given response. With `reset` the
// connection is reset once the response has been written, instead of closed.
const backend = (t, statusLine, raw = `HTTP/1.1 ${statusLine}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`, reset = false) => listen(t, net.createServer(socket => {
  socket.on('error', () => {});
  socket.once('data', () => (reset ? socket.write(raw, () => setTimeout(() => socket.resetAndDestroy(), 50)) : socket.end(raw)));
}));

const get = async (port, host, method = 'GET') => {
  // A relay that leaves the client waiting fails here instead of holding the test.
  const response = await fetch(`http://127.0.0.1:${port}/x`, { method, headers: { 'x-host': host }, signal: AbortSignal.timeout(5000) });
  return { status: response.status, body: await response.text() };
};

test('a head that cannot be relayed leaves the response untouched, and a declared trailer is dropped', async t => {
  const outcomes = [];
  const port = await listen(t, createServer((req, res) => {
    res.setHeader('x-before', 'kept');
    for (const [status, headers] of [[99, {}], [101, {}], [1000, {}], [200.5, {}], [204, { 'bad name': 'x' }], [304, { 'x-a': 'b\u0001' }], [200, { 'x-list': ['fine', 'b\n'] }]])
      outcomes.push(relayHead(res, status, headers), res.statusCode, res.headersSent);
    if (req.url === '/refused') return res.writeHead(502, { 'content-type': 'text/plain' }).end('answered for the backend');
    outcomes.push(relayHead(res, 299, { Trailer: 'x-sum', 'x-list': ['a', 'b'] }));
    res.end('body');
  }));
  const refused = await fetch(`http://127.0.0.1:${port}/refused`);
  assert.deepEqual([refused.status, await refused.text(), refused.headers.get('x-before')], [502, 'answered for the backend', 'kept']);
  const relayed = await fetch(`http://127.0.0.1:${port}/relayed`);
  assert.deepEqual([relayed.status, await relayed.text(), relayed.headers.get('trailer'), relayed.headers.get('x-list')], [299, 'body', null, 'a, b']);
  assert.deepEqual(outcomes.slice(0, 21), Array.from({ length: 7 }, () => [false, 200, false]).flat());
  assert.equal(outcomes.at(-1), true);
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
  const router = new EdgeRouter({ flow: Object.assign(createFlowRecorder(), { record: hop => hops.push(hop) }) });
  router.registerEndpoint({ endpointName: 'shop', hostName: 'shop.azurefd.net', kind: 'frontdoor', proxyMode: 'http-forward',
    origins: [{ name: 'origin', hostName: '127.0.0.1', httpPort: await backend(t, '099 Odd') }] });
  const handler = router.handler();
  const port = await listen(t, createServer((req, res) => { req.headers.host = 'shop.azurefd.net'; return handler(req, res); }));
  const refused = await get(port, 'odd');
  assert.equal(refused.status, 502);
  assert.equal(JSON.parse(refused.body).error.code, 'OriginResponseInvalid');
  assert.deepEqual(hops.filter(hop => hop.kind === 'edge-origin').map(hop => hop.status), [502]);
});

test('an origin that fails after its answer has begun is not answered twice, and a whole answer is still delivered', { timeout: 30000 }, async t => {
  const router = new EdgeRouter({});
  // Bytes after a complete response are a parse error on the origin connection, which arrives after the answer.
  const cases = {
    late: 'HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\nextra bytes',
    whole: 'HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nwholeextra bytes',
    trailer: 'HTTP/1.1 204 No Content\r\nTrailer: x-sum\r\n\r\n',
    cut: 'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial',
    reset: 'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial',
  };
  for (const [name, raw] of Object.entries(cases)) router.registerEndpoint({ endpointName: name, hostName: `${name}.azurefd.net`, kind: 'frontdoor', proxyMode: 'http-forward',
    origins: [{ name: 'origin', hostName: '127.0.0.1', httpPort: await backend(t, '', raw, name === 'reset') }] });
  const handler = router.handler();
  const failures = [];
  const uncaught = error => failures.push(error.code ?? error.message);
  process.on('uncaughtException', uncaught);
  t.after(() => process.off('uncaughtException', uncaught));
  const port = await listen(t, createServer((req, res) => { req.headers.host = `${req.headers['x-host']}.azurefd.net`; return handler(req, res); }));
  assert.equal((await get(port, 'late')).status, 502);
  assert.equal((await get(port, 'late', 'HEAD')).status, 502);
  assert.deepEqual(await get(port, 'whole'), { status: 200, body: 'whole' });
  assert.equal((await get(port, 'trailer')).status, 204);
  for (const name of ['cut', 'reset']) await assert.rejects(get(port, name), error => error.name !== 'TimeoutError', name);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(failures, []);
});

test('the AKS proxy answers 502 for a head it cannot relay, and finishes when the cluster fails mid-answer', { timeout: 30000 }, async t => {
  const manager = Object.create(AksClusterManager.prototype);
  const cases = {
    odd: 'HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n',
    late: 'HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\nextra bytes',
    whole: 'HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nwholeextra bytes',
    trailer: 'HTTP/1.1 204 No Content\r\nTrailer: x-sum\r\n\r\n',
    cut: 'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial',
    reset: 'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial',
  };
  manager.clustersByHost = new Map();
  for (const [name, raw] of Object.entries(cases)) manager.clustersByHost.set(`${name}.hcp.local`, { name, fqdn: `${name}.hcp.local`, adminToken: 'admin', ready: true,
    readyPromise: Promise.resolve(), endpointHost: '127.0.0.1', endpointPort: await backend(t, '', raw, name === 'reset') });
  const handler = manager.handler();
  const failures = [], finished = [];
  const uncaught = error => failures.push(error.code ?? error.message);
  process.on('uncaughtException', uncaught);
  t.after(() => process.off('uncaughtException', uncaught));
  const port = await listen(t, createServer((req, res) => {
    req.headers.host = `${req.headers['x-host']}.hcp.local`;
    req.headers.authorization = 'Bearer admin';
    handler(req, res).then(() => finished.push(req.headers['x-host']), error => failures.push(error.message));
  }));
  for (const name of ['odd', 'late']) assert.equal((await get(port, name)).status, 502, name);
  assert.deepEqual(await get(port, 'whole'), { status: 200, body: 'whole' });
  assert.equal((await get(port, 'trailer')).status, 204);
  for (const name of ['cut', 'reset']) await assert.rejects(get(port, name), error => error.name !== 'TimeoutError', name);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(failures, []);
  assert.deepEqual(finished, ['odd', 'late', 'whole', 'trailer', 'cut', 'reset']);
  const long = await fetch(`http://127.0.0.1:${port}/api/v1/pods`, { method: 'POST', headers: { 'x-host': 'whole' }, body: Buffer.alloc(8 * 1024 ** 2 + 1) });
  assert.equal(long.status, 413);
  const entry = { adminToken: 'admin' }, role = authorization => manager.authRole(entry, { authorization });
  assert.deepEqual(['Bearer admin', 'Bearer user', 'Bearer undefined', undefined].map(role), ['admin', null, null, null]);
});
