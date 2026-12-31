import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { createWorld } from '../../../apps/emulator/world.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { askedPath, coverApp, createFlowRecorder, recordOnFinish } from '../../azure-data-plane/src/flow-recorder.mjs';
import { createStorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';
import { assertCalled, assertCalledInOrder, assertNotCalled, recordedCalls } from '../../../testing/calls.cjs';

const app = 'orders-func.azurewebsites.net', other = 'billing-func.azurewebsites.net', account = 'ordersdata.queue.core.windows.net';
const authorization = 'Bearer globalstack-local-token';

async function listen(t, server) {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
}

const waitUntil = async ready => { for (let left = 200; !ready(); left -= 1) { assert.ok(left > 0); await new Promise(resolve => setTimeout(resolve, 10)); } };

/** A management API and a queue service that records its callers the way the listeners of a running app do. */
async function setup(t, limit) {
  const flow = createFlowRecorder({ limit }), storage = createStorageDataPlaneRouter();
  for (const source of [app, other]) coverApp(flow, source, [account], []);
  storage.authorizeToken = async () => ({ ok: true });
  storage.registerStorageAccount({ accountName: 'ordersdata', accountKey: Buffer.alloc(32, 1).toString('base64') });
  const handler = storage.queueHandler();
  const queues = await listen(t, createServer((req, res) => {
    recordOnFinish(flow, res, { from: req.headers['x-test-app'], to: req.headers.host, kind: 'app-service', method: req.method, path: req.url });
    return handler(req, res);
  }));
  const endpoint = `http://127.0.0.1:${await listen(t, createArmServer({ flow }))}`;
  const call = (from, method, path) => new Promise((resolve, reject) => {
    const body = method === 'POST' ? '<QueueMessage><MessageText>aGk=</MessageText></QueueMessage>' : '';
    request({ host: '127.0.0.1', port: queues, method, path, headers: { host: account, 'x-test-app': from, 'x-ms-version': '2023-11-03', authorization: 'Bearer local', 'content-length': body.length } },
      res => res.resume().on('end', () => resolve(res.statusCode))).on('error', reject).end(body);
  });
  for (const queue of ['orders', 'orders-poison', 'invoices']) assert.equal(await call(other, 'PUT', `/${queue}`), 201);
  return { flow, endpoint, call };
}

test('calls are filtered from one function to one queue, by operation and by time', async t => {
  const { flow, endpoint, call } = await setup(t);
  const list = async filter => (await recordedCalls(filter, { endpoint })).value;
  assert.equal(await call(app, 'POST', '/orders/messages?messagettl=60'), 201);
  assert.equal(await call(app, 'POST', '/orders-poison/messages'), 201);
  assert.equal(await call(app, 'POST', '/invoices/messages'), 201);
  assert.equal(await call(other, 'POST', '/orders/messages'), 201);
  await assertCalled({ source: other, target: `${account}/orders/messages` }, { endpoint });

  const toQueue = { source: app, target: `${account}/orders` };
  const [only, ...rest] = await list(toQueue);
  assert.deepEqual(rest, []);
  assert.deepEqual([only.source, only.target, only.operation, only.path, only.kind, only.status], [app, account, 'POST', '/orders/messages', 'app-service', 201]);
  assert.ok(Number.isInteger(only.durationMs));
  assert.deepEqual(await list({ source: app.toUpperCase(), target: `${account.toUpperCase()}/orders/`, operation: 'post' }), [only]);
  assert.deepEqual(await list({ ...toQueue, operation: 'GET' }), []);
  assert.equal((await list({ target: account })).length, 7);

  const after = new Date(Date.parse(only.time) + 1), before = new Date(Date.parse(only.time) - 1);
  assert.deepEqual(await list({ ...toQueue, since: only.time, until: only.time }), [only]);
  assert.deepEqual(await list({ ...toQueue, since: after }), []);
  assert.deepEqual(await list({ ...toQueue, until: before }), []);

  // A call in progress is listed, in the order in which the calls began.
  const id = flow.begin({ from: app, to: account, method: 'GET', path: '/orders/messages' });
  assert.deepEqual((await list(toQueue)).map(item => item.status), [201, null]);
  await call(other, 'GET', '/orders/messages');
  flow.record({ id, from: app, to: account, method: 'GET', path: '/orders/messages', status: 200, ms: 5 });
  await assertCalledInOrder([{ ...toQueue, operation: 'GET' }, { source: other, target: `${account}/orders`, operation: 'GET' }], { endpoint });
  assert.deepEqual((await list(toQueue)).map(item => item.status), [201, 200]);
});

test('unknown and malformed filters are refused, and the route needs the local token', async t => {
  const { endpoint } = await setup(t);
  const get = (query, init = {}) => fetch(`${endpoint}/_globalstack/calls${query}`, { headers: { authorization }, ...init });
  for (const query of ['?queue=orders', '?Source=client', '?source=', '?source=a%20b', `?source=${app}/x`, '?target=/orders', '?target=https://a.b/c', '?target=a.b/c%3Fd', '?target=a.b/c%20d',
    `?target=a.b/${'x'.repeat(199)}`, '?operation=send', '?operation=', '?since=yesterday', '?since=2026-01-31', '?since=2026-01-31T12:00:00', '?until=2026-13-01T00:00:00Z', '?since=2026-02-30T00:00:00Z',
    '?since=2026-01-02T00:00:00Z&until=2026-01-01T00:00:00Z', '?source=client&source=client']) {
    const response = await get(query);
    assert.equal(response.status, 400, query);
    assert.equal((await response.json()).error.code, 'InvalidFilter', query);
  }
  assert.equal((await get('?since=2026-01-31T12:00:00%2B02:00')).status, 200);
  assert.equal((await get('', { headers: {} })).status, 401);
  assert.equal((await get('', { method: 'DELETE' })).status, 405);
  await assert.rejects(recordedCalls({ queue: 'orders' }, { endpoint }), /answered 400: [^]*Unknown filter 'queue'/);
  await assert.rejects(recordedCalls({ target: undefined }, { endpoint }), TypeError);
  await assert.rejects(recordedCalls({}, { endpoint: 'http://127.0.0.1:1' }), /does not answer at http:\/\/127\.0\.0\.1:1 .*GLOBALSTACK_ENDPOINT/);
});

test('gaps are empty only for a pair of known hosts and a window that the record covers', async t => {
  const { flow, endpoint, call } = await setup(t, 6);
  const gaps = async filter => (await recordedCalls(filter, { endpoint })).gaps.join(' ');
  const toQueue = { source: app, target: account };
  const { time } = await recordedCalls({}, { endpoint });
  assert.ok(Math.abs(Date.now() - Date.parse(time)) < 5000);
  assert.equal(await gaps({ ...toQueue, since: time }), '');
  await assertNotCalled({ ...toQueue, since: time }, { endpoint });
  for (const filter of [{}, { source: app }, { target: account }]) assert.match(await gaps({ ...filter, since: time }), /source and a target together/);
  for (const filter of [{ source: 'client' }, { source: 'elsewhere.azurewebsites.net' }, { target: 'orderdata.queue.core.windows.net' }, { target: 'api.example.com' }]) {
    assert.match(await gaps({ ...toQueue, ...filter, since: time }), filter.source ? /'.*' is unknown: / : /does not record every call .* It does for ordersdata\.queue\.core\.windows\.net\.$/, JSON.stringify(filter));
    await assert.rejects(assertNotCalled({ ...toQueue, ...filter, since: time, operation: 'DELETE' }, { endpoint }), /Cannot tell/);
  }
  assert.match(await gaps(toQueue), /whole only from \d{4}-/);
  assert.match(await gaps({ ...toQueue, since: new Date(flow.wholeFrom() - 1) }), /whole only from/);
  assert.match(await gaps({ ...toQueue, since: new Date(Date.now() + 5000) }), /'since' is in the future/);
  await assert.rejects(assertNotCalled(toQueue, { endpoint }), /Give 'since'/);

  await call(app, 'POST', '/orders/messages');
  await assert.rejects(assertNotCalled({ ...toQueue, since: time }, { endpoint }), /found 1/);
  for (let index = 0; index < 7; index += 1) await call(other, 'GET', '/orders/messages');
  await waitUntil(() => !flow.list().some(hop => hop.from === app));
  await assert.rejects(assertNotCalled({ ...toQueue, since: time }, { endpoint }), /Cannot tell .*\n.*whole only from/);
  await waitUntil(() => flow.now() > flow.wholeFrom());
  await assertNotCalled({ ...toQueue, since: new Date(flow.wholeFrom()) }, { endpoint });
});

test('an app that is redeployed covers its hosts from then on, and the message names at most ten', async t => {
  const { flow, endpoint } = await setup(t), pause = () => new Promise(resolve => setTimeout(resolve, 5)), web = 'web.azurewebsites.net';
  const now = async () => { await pause(); const { time } = await recordedCalls({}, { endpoint }); await pause(); return time; };
  const gaps = async (target, since) => (await recordedCalls({ source: web, target, since }, { endpoint })).gaps.join(' ');
  const hosts = Array.from({ length: 12 }, (_, index) => `s${index}.blob.core.windows.net`), first = coverApp(flow, web, [account, 'db.example.com'], ['db.example.com']);
  const before = await now();
  assert.equal(await gaps(account, before), '');
  assert.match(await gaps('db.example.com', before), /does not record every call/);
  flow.coverage.delete(first);
  const second = coverApp(flow, web, hosts, []);
  assert.match(await gaps(account, before), /It does for s0\.blob(\S+ ){9}\S+ and 2 more\.$/);
  flow.coverage.delete(second);
  coverApp(flow, web, [account], []);
  assert.match(await gaps(account, before), /only from .*deployed or connected/);
  assert.equal(await gaps(account, await now()), '');
  assert.deepEqual(coverApp(null, 'client', [account], [])('client'), []);
});

test('a system clock that steps back does not put a call before an earlier time', async t => {
  const { flow, endpoint, call } = await setup(t), real = Date.now;
  const { time: since } = await recordedCalls({}, { endpoint });
  t.after(() => { Date.now = real; });
  Date.now = () => real() - 60_000;
  await call(app, 'POST', '/orders/messages');
  await waitUntil(() => flow.list().length);
  await assert.rejects(assertNotCalled({ source: app, target: account, since }, { endpoint }), /found 1/);
  assert.ok(Date.parse((await recordedCalls({}, { endpoint })).time) >= Date.parse(since));
});

test('a system clock that was ahead for a moment does not stop the time of the record', t => {
  const real = Date.now, flow = createFlowRecorder();
  t.after(() => { Date.now = real; });
  Date.now = () => real() + 3_600_000;
  const ahead = flow.now(), at = real();
  Date.now = () => at;
  assert.equal(flow.now(), ahead);
  Date.now = () => at + 50;
  assert.equal(flow.now(), ahead + 50);
});

test('calls in progress are bounded, and one that is dropped moves the start of the record', () => {
  const flow = createFlowRecorder({ limit: 3 }), start = Date.now() + 60_000;
  const begin = index => flow.begin({ from: app, to: account, method: 'GET', path: '/', at: new Date(start + index).toISOString() });
  const first = begin(0);
  for (let index = 1; index < 3; index += 1) begin(index);
  assert.ok(flow.wholeFrom() < start);
  begin(3);
  assert.equal(flow.running().length, 3);
  assert.equal(flow.wholeFrom(), start + 1);
  flow.record({ id: first, from: app, to: account, method: 'GET', path: '/', status: 200, ms: 1 });
  assert.equal(flow.list().length, 1);
});

test('a recorded path is the one that was asked for', () => {
  for (const [target, path] of [['/a/b?x=/y', '/a/b'], ['http://Host.example:80/a?b', '/a'], ['https://host.example', '/'], ['//a/x', '//a/x'], ['/x/../orders/./1', '/orders/1'], ['/a/%2e%2E/b', '/b'],
    ['/a%2Fb/%zz', '/a%2Fb/%zz'], ['/caf\u00c3\u00a9', '/caf%c3%a9'], ['*', '/*'], [undefined, '/']]) assert.equal(askedPath(target), path, target);
});

test('hosts and paths are compared as a server reads them', async t => {
  const { flow, endpoint } = await setup(t), since = new Date();
  const add = (to, path) => flow.record({ from: app, to, method: 'GET', path, status: 200, ms: 0 });
  const count = async target => (await recordedCalls({ source: app, target, since }, { endpoint })).value.length;
  add('api.example.com', '/a%2Db//c?key=1');
  add('API.example.com.:8080', 'http://api.example.com/y/../x');
  add('localhost:81', '/v');
  add('long.example.com', `/${'%41'.repeat(100)}`);
  add('two.example.com', '//z/orders/1');
  add('two.example.com', `//${'z'.repeat(150)}/${'%41'.repeat(100)}`);
  for (const [target, expected] of [['api.example.com', 2], ['api.example.com:443', 2], ['api.example.com:8080/x', 1], ['api.example.com:9090', 1], ['api.example.com/a-b', 1], ['api.example.com//a%2db/c//', 1],
    ['api.example.com/A-B/c', 1], ['api.example.com/a', 0], ['api.example.com./q/../a-b/./c', 1], ['127.0.0.1:81/v', 1], ['[::1]:81', 1], ['localhost:82', 0], ['two.example.com/orders', 1], ['two.example.com/z/orders', 1], ['two.example.com/z', 1], [`two.example.com/${'A'.repeat(100)}`, 1], [`long.example.com/${'A'.repeat(100)}`, 1], [`long.example.com/${'B'.repeat(100)}`, 0]]) assert.equal(await count(target), expected, target);
});

test('helpers wait for a late call, keep the order and explain a failure', async t => {
  const { flow, endpoint, call } = await setup(t);
  const { time: since } = await recordedCalls({}, { endpoint });
  const orders = { source: app, target: `${account}/orders`, since }, invoices = { source: app, target: `${account}/invoices`, since };
  await assertNotCalled(orders, { endpoint });
  setTimeout(() => call(app, 'POST', '/orders/messages'), 100);
  assert.equal((await assertCalled(orders, { endpoint })).length, 1);
  await call(app, 'POST', '/invoices/messages');
  assert.deepEqual((await assertCalledInOrder([orders, invoices], { endpoint })).map(item => item.path), ['/orders/messages', '/invoices/messages']);

  const isAssertion = pattern => error => error.name === 'AssertionError' && pattern.test(error.message);
  await assert.rejects(assertCalledInOrder([invoices, orders], { endpoint, timeoutMs: 100 }), isAssertion(/No finished call matches .*orders".* after:\n.*invoices[^]*match the filter alone:\n.*\/orders\/messages 201/));
  await assert.rejects(assertCalled({ ...orders, operation: 'DELETE' }, { endpoint, timeoutMs: 100 }), isAssertion(/No finished call matches/));
  await assert.rejects(assertNotCalled(orders, { endpoint }), isAssertion(/found 1:\n.*POST \/orders\/messages 201/));
  flow.begin({ from: app, to: account, method: 'GET', path: '/orders-poison/messages' });
  await assert.rejects(assertNotCalled({ source: app, target: `${account}/orders-poison`, since }, { endpoint }), isAssertion(/in progress/));
  await assert.rejects(assertCalled({ source: app, target: `${account}/orders-poison`, since }, { endpoint, timeoutMs: 100 }), isAssertion(/in progress/));
});

test('the package holds the helpers, and test files of both module kinds load them by its name', async t => {
  const root = fileURLToPath(new URL('../../../', import.meta.url)), project = await mkdtemp(join(tmpdir(), 'globalstack-calls-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, 'node_modules'));
  await symlink(root, join(project, 'node_modules/globalstack-azure'));
  await writeFile(join(project, 'a.cjs'), "const { assertCalled } = require('globalstack-azure/testing/calls.cjs'); console.log(typeof assertCalled);");
  await writeFile(join(project, 'b.mjs'), "import { assertNotCalled } from 'globalstack-azure/testing/calls.cjs'; console.log(typeof assertNotCalled);");
  for (const file of ['a.cjs', 'b.mjs']) assert.equal((await promisify(execFile)(process.execPath, [join(project, file)])).stdout, 'function\n');
  const { stdout } = await promisify(execFile)('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, maxBuffer: 1 << 26 });
  const files = Object.values(JSON.parse(stdout))[0].files.map(file => file.path);
  assert.deepEqual(files.filter(file => file.startsWith('testing/')), ['testing/calls.cjs', 'testing/globalstack_calls.py']);
});

test('the Python helpers pass their sample test', async t => {
  const { flow, endpoint, call } = await setup(t);
  await call(app, 'POST', '/orders/messages');
  await call(app, 'POST', '/invoices/messages');
  flow.begin({ from: app, to: account, method: 'GET', path: '/orders-poison/messages' });
  const { stderr } = await promisify(execFile)('python3', ['-B', '-m', 'unittest', '-v', 'test_recorded_calls'], { cwd: fileURLToPath(new URL('./support/', import.meta.url)),
    env: { PATH: process.env.PATH, PYTHONPATH: fileURLToPath(new URL('../../../testing/', import.meta.url)), GLOBALSTACK_ENDPOINT: endpoint }, timeout: 30000 });
  assert.match(stderr, /Ran 4 tests/);
});

test('a running emulator records a call through a gateway', async t => {
  const world = await createWorld({});
  t.after(() => world.dispose());
  const backend = await listen(t, createServer((req, res) => res.end('ok')));
  const endpoint = `http://127.0.0.1:${await listen(t, world.servers.arm)}`, gateway = await listen(t, world.servers.apiManagement);
  const service = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/shop/providers/Microsoft.ApiManagement/service/shop';
  const put = async (path, body) => assert.ok((await fetch(`${endpoint}${path}?api-version=2022-08-01`, { method: 'PUT', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(body) })).ok, path);
  await put('/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/shop', { location: 'westus2' });
  await put(service, { location: 'westus2', sku: { name: 'Developer', capacity: 1 }, properties: { publisherEmail: 'a@example.com', publisherName: 'shop' } });
  await put(`${service}/apis/orders`, { properties: { displayName: 'orders', path: 'orders', protocols: ['https'], serviceUrl: `http://127.0.0.1:${backend}`, subscriptionRequired: false } });
  await put(`${service}/apis/orders/operations/get`, { properties: { displayName: 'get', method: 'GET', urlTemplate: '/*' } });
  const inbound = { source: 'client', target: 'shop.azure-api.net/orders', since: (await recordedCalls({}, { endpoint })).time };
  await assertNotCalled(inbound, { endpoint });
  await new Promise((resolve, reject) => request({ host: '127.0.0.1', port: gateway, path: '/orders/1', headers: { host: 'shop.azure-api.net' } }, res => res.resume().on('end', resolve)).on('error', reject).end());
  const calls = await assertCalledInOrder([inbound, { source: 'shop.azure-api.net', target: `127.0.0.1:${backend}/1`, operation: 'GET' }], { endpoint });
  assert.deepEqual(calls.map(item => item.status), [200, 200]);
});
