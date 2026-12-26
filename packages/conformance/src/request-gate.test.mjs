import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http, { createServer } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as turn, setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connect as connectTls } from 'node:tls';
import { createRequestGate, gateSettings } from '../../../apps/emulator/request-gate.mjs';
import { guardRequests } from '../../../apps/emulator/request-guard.mjs';
import { listKeysResultForResourceId } from '../../core/src/resource-store.mjs';
import { emulator, group } from './support/limited-emulator.mjs';
import { storageExchange } from './support/storage-http.mjs';

const read = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks); };
const until = async (condition, what) => { for (const deadline = Date.now() + 20_000; !await condition(); await turn()) assert.ok(Date.now() < deadline, what); };

/** A listener behind a gate. `handler` gets the request, the response and its number. */
async function gated(t, limits, handler = async (req, res) => { res.end(String((await read(req)).length)); }) {
  const gate = createRequestGate(limits), server = createServer((req, res) => { calls.push(req.url); return handler(req, res); }), calls = [];
  guardRequests(server, gate);
  gate.track(server);
  gate.watch(server);
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { gate, calls, port: server.address().port, empty: () => until(() => gate.held().bytes === 0 && gate.held().requests === 0, `still held: ${JSON.stringify(gate.held())}`) };
}

/** A raw connection that collects what comes back. */
function client(port, text = '') {
  const socket = net.connect(port, '127.0.0.1');
  const state = { socket, text: '', closed: false, write: more => socket.write(more), answer: () => until(() => state.text.includes('\r\n\r\n') || state.closed, 'no answer').then(() => state.text),
    end: () => until(() => state.closed, 'the connection stayed open').then(() => state.text) };
  socket.on('data', chunk => { state.text += chunk; });
  socket.on('error', () => {});
  socket.on('close', () => { state.closed = true; });
  if (text) socket.write(text);
  return state;
}
const put = (path, length, body = '') => `PUT ${path} HTTP/1.1\r\nHost: localhost\r\n${length === null ? 'Transfer-Encoding: chunked' : `Content-Length: ${length}`}\r\n\r\n${body}`;
const status = text => Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1] ?? 0);
const kib = 1024;

test('a body above the cap is refused, by its declared length and by what arrives, and never reaches the handler', async t => {
  const { port, calls, empty } = await gated(t, { maxBytes: 64 * kib });
  // Refused before a byte of the body is sent.
  const declared = client(port, put('/declared', 64 * kib + 1));
  assert.match(await declared.answer(), /^HTTP\/1\.1 413 [^]*x-ms-error-code: RequestBodyTooLarge[^]*"code":"RequestBodyTooLarge"/);
  const piece = `${(8 * kib).toString(16)}\r\n${'a'.repeat(8 * kib)}\r\n`;
  const chunked = client(port, put('/chunked', null, piece.repeat(9)));
  assert.equal(status(await chunked.answer()), 413);
  assert.deepEqual(calls, []);
  const fits = client(port, put('/fits', null, `${piece.repeat(8)}0\r\n\r\n`));
  assert.match(await fits.answer(), /^HTTP\/1\.1 200 /);
  for (const { socket } of [declared, chunked, fits]) socket.destroy();
  await empty();
});

test('unread answers hold back new requests, also those sent ahead on one connection', async t => {
  const text = 'a'.repeat(8 * kib * kib), get = path => `GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`;
  const { port, calls, empty } = await gated(t, { maxUnreadBytes: 4 * kib * kib, headersMs: 300, bodyMs: 300 }, async (req, res) => { await read(req); res.end(req.url === '/small' ? 'small' : text); });
  const unread = Array.from({ length: 10 }, () => { const socket = net.connect(port, '127.0.0.1').on('error', () => {}).pause(); socket.write(get('/large').repeat(8)); return socket; });
  let refused;
  await until(async () => { refused = client(port, put('/small', 1, 'a')); return status(await refused.answer()) === 503; }, 'nothing was refused');
  assert.match(refused.text, /retry-after: 10[^]*"code":"ServerBusy"/i);
  // The system takes a part of the answers for a client that does not read.
  assert.ok(calls.filter(url => url === '/large').length <= 4, calls.join());
  // Both of these are refused, the first while the answer to the second waits for its turn.
  const both = client(port, get('/first') + put('/huge', 99_999_999));
  assert.match(await both.answer(), /^HTTP\/1\.1 503 /);
  both.socket.destroy();
  // A client that never reads loses its connection in time.
  await empty();
  for (const socket of unread) socket.destroy();
  const served = client(port, put('/small', 1, 'a'));
  assert.equal(status(await served.answer()), 200);
  served.socket.destroy();
  // One answer of any size is sent whole.
  const alone = await new Promise((resolve, reject) => { http.get({ host: '127.0.0.1', port, path: '/alone', agent: false }, async res => resolve((await read(res)).length)).on('error', reject); });
  assert.equal(alone, text.length);
});

test('a client that sends a large refused body before it reads still gets the answer', async t => {
  const { port, empty } = await gated(t, { maxBytes: 64 * kib });
  for (const headers of [{ 'content-length': 32 * kib * kib }, {}]) {
    const answer = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'PUT', path: '/large', headers, agent: false }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      const block = Buffer.alloc(kib * kib);
      for (let sent = 0; sent < 32; sent += 1) req.write(block);
      req.end();
    });
    assert.equal(answer, 413);
  }
  await empty();
});

test('a body finely chunked arrives whole and in order', async t => {
  let body;
  const { port, empty } = await gated(t, { maxBytes: 64 * kib }, async (req, res) => { body = await read(req); res.end(); });
  const digits = Array.from({ length: 700 }, (_, index) => String(index % 10));
  const long = 'x'.repeat(2 * kib);
  const { answer } = client(port, put('/', null, `${digits.map(digit => `1\r\n${digit}\r\n`).join('')}800\r\n${long}\r\n1\r\nz\r\n0\r\n\r\n`));
  assert.equal(status(await answer()), 200);
  assert.equal(body.toString(), `${digits.join('')}${long}z`);
  await empty();
});

test('a full budget refuses further bodies, serves requests without one, and is whole again when the holders leave', async t => {
  const { port, gate, calls, empty } = await gated(t, { maxBytes: 64 * kib });
  const holders = [1, 2].map(index => client(port, put(`/held${index}`, 32 * kib, 'a'.repeat(32 * kib - 1))));
  await until(() => gate.held().bytes === 64 * kib - 2, 'the bodies did not arrive');
  const refused = await client(port, put('/late', 10, 'a'.repeat(10))).end();
  assert.match(refused, /^HTTP\/1\.1 503 [^]*retry-after: 10\r\n[^]*"code":"ServerBusy"/i);
  // The same without a declared length, so that only the arriving bytes can tell.
  assert.equal(status(await client(port, put('/late', null, 'a\r\naaaaaaaaaa\r\n0\r\n\r\n')).end()), 503);
  assert.equal(gate.held().bytes, 64 * kib - 2, 'a refused body stayed in the budget');
  assert.equal(status(await client(port, 'GET /read HTTP/1.1\r\nHost: localhost\r\n\r\n').answer()), 200);
  holders[0].socket.destroy();
  await until(() => gate.held().bytes === 32 * kib - 1, 'an aborted body stayed in the budget');
  assert.equal(status(await client(port, put('/again', 10, 'a'.repeat(10))).answer()), 200);
  holders[1].write('a');
  assert.equal(status(await holders[1].answer()), 200);
  await empty();
  assert.deepEqual(calls, ['/read', '/again', '/held2']);
});

test('a body stays in the budget while its handler works, also after the client left', async t => {
  const release = [];
  const { port, gate, empty } = await gated(t, { maxBytes: 64 * kib }, async (req, res) => { await read(req); await new Promise(resolve => { release.push(resolve); }); res.end(); });
  const left = client(port, put('/', 100, 'a'.repeat(100))), stays = client(port, put('/', 50, 'a'.repeat(50)));
  await until(() => release.length === 2, 'the handlers did not start');
  left.socket.destroy();
  await until(() => gate.held().requests === 1, 'the abandoned request stayed open');
  assert.equal(gate.held().bytes, 150);
  for (const finish of release) finish();
  assert.equal(status(await stays.answer()), 200);
  await empty();
  // Counted down exactly once: a second release would leave less than nothing.
  assert.equal(gate.held().bytes, 0);
});

test('a slow body is answered 408 and slow headers lose the connection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { port, gate, calls, empty } = await gated(t, {});
  // A length that promises more than ever arrives.
  const body = client(port, put('/slow', 1000, 'a'));
  await until(() => gate.held().bytes === 1, 'the body did not start');
  const headers = client(port, 'GET / HTTP/1.1\r\nX-Slow: ');
  const silent = client(port);
  await until(() => gate.held().connections === 3, 'not connected');
  t.mock.timers.tick(9_999);
  assert.equal(gate.held().connections, 3);
  t.mock.timers.tick(1);
  await headers.end();
  await silent.end();
  assert.equal(gate.held().requests, 1);
  t.mock.timers.tick(19_999);
  assert.equal(gate.held().bytes, 1);
  t.mock.timers.tick(1);
  assert.equal(status(await body.end()), 408);
  await empty();
  assert.deepEqual(calls, []);
});

test('a connection keeps no time limit while its request is handled, and has one again for reading the answer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let answer;
  const { port, gate } = await gated(t, {}, (_req, res) => { answer = () => res.end(Buffer.alloc(64 * kib * kib)); });
  const slow = client(port, 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
  slow.socket.pause();
  await until(() => answer, 'not handled');
  t.mock.timers.tick(600_000);
  assert.equal(gate.held().connections, 1);
  answer();
  assert.deepEqual([gate.held().requests, gate.held().connections], [1, 1]);
  t.mock.timers.tick(30_000);
  await until(() => gate.held().connections === 0, 'an unread answer kept its connection');
  assert.equal(gate.held().requests, 0);
  slow.socket.destroy();
});

test('past the connection limit the one that waited longest makes room, and one with an open request never does', async t => {
  const open = [];
  const { port, gate } = await gated(t, { maxConnections: 3 }, (_req, res) => { open.push(res); });
  const working = client(port, 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await until(() => open.length === 1, 'not handled');
  const first = client(port, 'GET / HTTP/1.1\r\n');
  await until(() => gate.held().connections === 2, 'not connected');
  const second = client(port, 'GET / HTTP/1.1\r\n');
  await until(() => gate.held().connections === 3, 'not connected');
  const honest = client(port, 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await first.end();
  await until(() => open.length === 2, 'not handled');
  assert.deepEqual([second.closed, gate.held().connections], [false, 3]);
  client(port, 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await second.end();
  await until(() => open.length === 3, 'not handled');
  // Every connection works on a request now, so a new one is closed.
  await client(port, 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n').end();
  for (const res of open) res.end('done');
  assert.equal(status(await working.answer()), 200);
  assert.equal(status(await honest.answer()), 200);
});

test('requests past the limit are refused, whatever connection they share, and the next one is served', async t => {
  const open = [];
  const { port, gate, empty } = await gated(t, { maxRequests: 2 }, async (req, res) => { await read(req); open.push(res); });
  const pipelined = client(port, 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n'.repeat(2));
  await until(() => open.length === 2, 'not handled');
  assert.match(await client(port, 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n').end(), /^HTTP\/1\.1 503 [^]*ServerBusy/);
  assert.equal(status(await client(port, put('/', 5, 'aaaaa')).end()), 503);
  assert.equal(gate.held().requests, 2);
  for (const res of open.splice(0)) res.end();
  await pipelined.answer();
  await empty();
  client(port, 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await until(() => open.length === 1, 'not served again');
});

test('a connection that sends too many requests ahead of the answers is closed', async t => {
  const { port, calls, empty } = await gated(t, { maxPipelined: 3 }, () => {});
  await client(port, 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n'.repeat(5)).end();
  assert.deepEqual(calls, []);
  await empty();
});

test('a request sent before a refused one on its connection keeps its answer', async t => {
  const { port, calls, empty } = await gated(t, { maxBytes: 8 });
  for (let round = 0; round < 20; round += 1) {
    const both = client(port, put('/before', 2, 'hi') + put('/refused', 99_999_999) + 'a');
    await until(() => /HTTP[^]*HTTP/.test(both.text) || both.closed, 'no second answer');
    assert.deepEqual([...both.text.matchAll(/HTTP\/1\.1 (\d+)/g)].map(match => match[1]), ['200', '413']);
    both.socket.destroy();
  }
  assert.deepEqual(calls, Array(20).fill('/before'));
  await empty();
});

test('requests sent behind a refused one on its connection are not carried out', async t => {
  const { port, calls, empty } = await gated(t, { maxBytes: 8 });
  // Node ends the process when it answers a request after one that closes the connection.
  for (let round = 0; round < 50; round += 1) {
    const held = client(port, put('/refused', 16, 'a'.repeat(16)) + put('/behind', 2, 'hi').repeat(4));
    assert.match(await held.end(), /^HTTP\/1\.1 413 (?![^]*HTTP)/);
  }
  assert.deepEqual(calls, []);
  await empty();
});

test('a request whose connection is closed as its body ends either has the whole body or is not handled', async t => {
  const seen = [];
  const { gate, port, empty } = await gated(t, { maxPipelined: 2 }, async (req, res) => { seen.push([(await read(req)).length, gate.held().bytes >= 5]); await turn(); res.end(); });
  // The third one closes the connection in the same read that ended the body of the second.
  await client(port, put('/', 5, 'hello').repeat(3)).end();
  await empty();
  assert.deepEqual(seen.filter(([length, held]) => length !== 5 || !held), []);
});

test('what a client sent while the process was busy counts as in time', async t => {
  const limit = 200, { port } = await gated(t, { headersMs: limit, bodyMs: limit });
  const headers = client(port), body = client(port, put('/', 4, 'ab'));
  await Promise.all([headers, body].map(({ socket }) => once(socket, 'connect')));
  await pause(limit / 4);
  // Past the timers of this turn, so that they come before the reads of the next one. The system takes the writes in meanwhile.
  await turn();
  headers.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
  body.write('cd');
  for (const end = Date.now() + 2 * limit; Date.now() < end;);
  assert.deepEqual([status(await headers.answer()), status(await body.answer())], [200, 200]);
});

test('the setting takes a positive whole number of bytes and is read only with the grader', () => {
  assert.deepEqual(gateSettings({}), { maxBytes: 16 * kib * kib });
  for (const value of ['0', '-1', '1.5', 'much']) assert.throws(() => gateSettings({ GLOBALSTACK_MAX_INFLIGHT_BYTES: value }), /positive whole number of bytes/);
});

const settings = { GLOBALSTACK_MAX_INFLIGHT_BYTES: String(64 * kib) };
const authorized = length => `PUT ${group}?api-version=2022-09-01 HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer globalstack-local-token\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n\r\n`;

test('refusals are completions with their limit, and the grader seals while bodies and connections flood the listeners', { timeout: 120_000 }, async t => {
  const env = await emulator(t, { ...settings, GLOBALSTACK_EVALUATION_PROFILE: 'private-storage' });
  const large = 'a'.repeat(5 * kib * kib);
  // A refusal is answered at once, and its completion is written when the rest of the body has been read.
  const settled = () => until(async () => (await env.grader('/summary')).json.activity.inFlight === 0, 'a refused request is still open');
  for (const listener of ['arm', 'blob']) {
    const answer = await env.call(listener, 'PUT', `${group}?api-version=2022-09-01`, undefined, large);
    assert.deepEqual([answer.status, answer.json.error.code], [413, 'RequestBodyTooLarge'], listener);
    await settled();
  }
  // By a hosted name on the management port, which hands the request to blob storage.
  assert.equal((await env.call('arm', 'PUT', '/c/b', 'acct.blob.localhost', large)).status, 413);
  await settled();
  const holders = Array.from({ length: 64 }, () => client(env.ports.arm, authorized(1024) + 'a'.repeat(1023)));
  await until(async () => (await env.grader('/summary')).json.activity.inFlight === 64, 'the bodies are not open');
  // Only now: past the connection limit, one whose request has not been read yet makes room.
  const silent = Array.from({ length: 300 }, () => client(env.ports.blob, 'GET / HTTP/1.1\r\nX: '));
  await until(async () => (await env.arm('PUT', group, '2022-09-01', { location: 'eastus', tags: { filler: 'a'.repeat(100) } })).status === 503, 'the budget did not fill');
  assert.equal((await env.arm('GET', group, '2022-09-01')).status, 200);
  const sealed = await env.grader('/seal?drainMs=0', 'POST');
  assert.deepEqual([sealed.status, sealed.json.cut], [200, 64]);
  const { entries } = (await env.grader('/seal/activity?limit=10000')).json;
  const limits = entries.filter(entry => entry.limit).map(entry => [entry.listener, entry.status, entry.limit]);
  assert.deepEqual(limits.slice(0, 3), [['arm', 413, 'bodyBytes'], ['blob', 413, 'bodyBytes'], ['blob', 413, 'bodyBytes']]);
  assert.deepEqual(limits.at(-1), ['arm', 503, 'bytesInFlight']);
  for (const { socket } of [...holders, ...silent]) socket.destroy();
  await env.healthy('after the flood');
});

test('without the grader a large blob is stored and nothing is refused', { timeout: 120_000 }, async t => {
  const env = await emulator(t, { ...settings, GLOBALSTACK_GRADER_PORT: 'off' });
  const account = 'limitacct', id = `${group}/providers/Microsoft.Storage/storageAccounts/${account}`;
  await env.ok('PUT', id, '2023-01-01', { location: 'eastus', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties: {} });
  const { value: key } = listKeysResultForResourceId(id).keys[0];
  const blob = (method, path, body, headers) => storageExchange({ account, key, surface: 'blob', origin: `http://127.0.0.1:${env.ports.blob}`, method, path, body, headers });
  const made = await blob('PUT', '/large?restype=container');
  assert.equal(made.status, 201, JSON.stringify(made));
  assert.equal((await blob('PUT', '/large/blob', 'a'.repeat(20 * kib * kib), { 'x-ms-blob-type': 'BlockBlob' })).status, 201);
  // More open bodies than the gate would admit.
  const holders = Array.from({ length: 130 }, () => client(env.ports.arm, authorized(1024) + 'a'.repeat(1023)));
  assert.equal((await env.arm('PUT', group, '2022-09-01', { location: 'eastus', tags: { filler: 'a'.repeat(100) } })).status, 200);
  for (const { socket } of holders) socket.destroy();
});

test('HTTPS and proxied names pass the same gate', { timeout: 120_000, skip: spawnSync('openssl', ['version']).status !== 0 && 'openssl is not available' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-gate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = await emulator(t, { ...settings, GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_AZURE_PROXY: 'strict', GLOBALSTACK_TLS_DIR: directory });
  // A process of its own, so that it can trust the local certificate.
  const peer = fork(fileURLToPath(new URL('./support/https-client.mjs', import.meta.url)), { env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: env.tls.certificateFile } });
  t.after(() => peer.kill());
  const ask = async message => { peer.send({ method: 'PUT', path: '/c/b', ...message }); return (await once(peer, 'message'))[0]; };
  const headers = host => ({ host, 'content-length': String(64 * kib + 1), authorization: 'Bearer globalstack-local-token' });
  for (const message of [{ port: env.tls.port, headers: headers('localhost') }, { proxy: env.ports.arm, headers: headers('acct.blob.core.windows.net') },
    { proxy: env.ports.arm, headers: headers('config.azconfig.io') }]) {
    const answer = await ask(message);
    assert.deepEqual([answer.status, /RequestBodyTooLarge/.test(answer.text)], [413, true], JSON.stringify(answer));
  }
});
