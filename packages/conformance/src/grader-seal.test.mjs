import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { activityRequests, createActivityLog, createGrader, graderSettings, verifyActivityPage } from '../../../apps/emulator/grader.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { fixedPorts } from './support/fixed-ports.mjs';

const token = 'grader-seal-'.padEnd(40, 'x');
const subscriptionId = '00000000-0000-0000-0000-000000000000';
const groupPath = name => `/subscriptions/${subscriptionId}/resourceGroups/${name}?api-version=2022-09-01`;
const accountPath = name => `/subscriptions/${subscriptionId}/resourceGroups/sealed/providers/Microsoft.Storage/storageAccounts/${name}?api-version=2023-05-01`;
const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));
const randomPorts = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
const sha256 = text => createHash('sha256').update(text).digest('hex');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const receiptFields = ['sealed', 'startedAt', 'chainId', 'genesis', 'head', 'count', 'stateHash', 'drained', 'cut', 'refused', 'resources'];

async function call(port, method, path, { headers = {}, body } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, text, json };
}

async function start(t, extra = {}) {
  const child = fork(server, [], { silent: true, env: await fixedPorts({ PATH: process.env.PATH, HOME: process.env.HOME, ...randomPorts, GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, ...extra }) });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  child.stdout.resume();
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  const ready = await Promise.race([once(child, 'message').then(([message]) => message), exited.then(([code]) => ({ type: 'exit', code }))]);
  assert.equal(ready.type, 'ready', stderr);
  const { ports } = ready;
  const arm = (method, path, body) => call(ports.arm, method, path,
    { headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const grader = (method, path, body) => call(ports.grader, method, path, { headers: { authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { ports, tls: ready.tls, arm, grader, alive: () => child.exitCode === null };
}

/** Every page of the frozen or the live log, checked to be one chain. */
async function activity(grader, route = '/grader/v1/seal/activity') {
  const entries = [];
  let after = 0, previousHash = null, page;
  do {
    page = (await grader('GET', `${route}?after=${after}&limit=3`)).json;
    assert.ok(verifyActivityPage(page), `page after ${after} does not verify`);
    assert.equal(page.previousHash, previousHash ?? page.genesis);
    entries.push(...page.entries);
    previousHash = page.entries.at(-1)?.hash ?? page.previousHash;
    after = page.nextAfter;
  } while (after !== null);
  return { ...page, entries };
}

async function resources(grader, limit = 2) {
  const value = [];
  let after = null, pages = 0, page;
  do {
    page = (await grader('GET', `/grader/v1/seal/resources?limit=${limit}${after ? `&after=${after}` : ''}`)).json;
    value.push(...page.value);
    after = page.nextAfter;
    pages += 1;
  } while (after !== null);
  assert.equal(page.count, value.length);
  return { value, pages };
}

async function inFlight(grader, count) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if ((await grader('GET', '/grader/v1/summary')).json.activity.inFlight === count) return;
    await pause(10);
  }
  assert.fail(`never ${count} requests in flight`);
}
const lifecycle = async grader => (await grader('GET', '/grader/v1/summary')).json.lifecycle;
const delay = (grader, ms) => grader('PUT', '/grader/v1/faults', { rules: [{ id: 'slow', match: { listener: 'arm', method: 'PUT' }, effect: { type: 'delay', ms } }] });

test('a seal freezes the state and the log, answers with a receipt that both can be checked against, and turns every agent request away', { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-seal-tls-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { ports, tls, arm, grader } = await start(t, { GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: directory });
  for (const name of ['sealed', 'b', 'c', 'd']) assert.equal((await arm('PUT', groupPath(name), { location: 'eastus', tags: { note: 'caf\u00e9 \u{1f600}' } })).status, 201);
  assert.ok((await arm('PUT', accountPath('sealedstore01'), { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } })).status < 300);

  // Before the seal.
  assert.equal(await lifecycle(grader), 'open');
  assert.equal((await grader('GET', '/grader/v1/summary')).json.seal, null);
  const notYet = await grader('GET', '/grader/v1/seal');
  assert.deepEqual([notYet.status, notYet.json.error.code], [404, 'NotSealed']);
  for (const path of ['/grader/v1/seal/resources', '/grader/v1/seal/activity']) {
    const early = await grader('GET', path);
    assert.deepEqual([early.status, early.json.error.code], [409, 'NotSealed'], path);
    assert.equal((await grader('POST', path)).status, 405, path);
  }
  for (const method of ['PUT', 'DELETE']) assert.equal((await grader(method, '/grader/v1/seal')).status, 405);
  for (const path of ['/grader/v1/seal/other', '/grader/v1/seal/resources/restore', '/grader/v1/seal/']) assert.equal((await grader('GET', path)).status, 404, path);
  for (const value of ['-1', '1.5', 'x', '', '20001', '1e3', '999999']) {
    const bad = await grader('POST', `/grader/v1/seal?drainMs=${value}`);
    assert.deepEqual([bad.status, bad.json.error.code], [400, 'InvalidParameter'], value);
  }
  for (const [method, path] of [['POST', '/grader/v1/seal'], ['GET', '/grader/v1/seal'], ['GET', '/grader/v1/seal/resources'], ['GET', '/grader/v1/seal/activity']]) {
    assert.equal((await call(ports.blob, method, path, { headers: { authorization: `Bearer ${token}` } })).status, 404, path);
  }
  assert.equal(await lifecycle(grader), 'open');

  const idle = net.connect(ports.queue, '127.0.0.1');
  idle.on('error', () => {});
  await once(idle, 'connect');
  idle.write('GET /_globalstack/health HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await once(idle, 'data');
  const idleClosed = once(idle, 'close');

  const before = (await grader('GET', '/grader/v1/resources')).json;
  const sealed = await grader('POST', '/grader/v1/seal');
  assert.equal(sealed.status, 200, sealed.text);
  await idleClosed;
  const receipt = sealed.json, summary = (await grader('GET', '/grader/v1/summary')).json;
  assert.deepEqual(Object.keys(receipt), receiptFields);
  assert.deepEqual([receipt.drained, receipt.cut, receipt.refused, receipt.resources, receipt.startedAt, receipt.chainId], [true, 0, 0, before.count, summary.startedAt, summary.activity.chainId]);
  assert.deepEqual([summary.lifecycle, summary.seal], ['sealed', { refused: 0 }]);

  // The log ends at the seal entry, which carries the hash of the state.
  const log = await activity(grader), last = log.entries.at(-1);
  assert.deepEqual([log.genesis, log.head, log.count, last.hash, last.seq, last.time], [receipt.genesis, receipt.head, receipt.count, receipt.head, receipt.count, receipt.sealed]);
  assert.deepEqual(Object.keys(last), ['seq', 'time', 'phase', 'listener', 'stateHash', 'resources', 'drained', 'cut', 'refused', 'hash']);
  assert.deepEqual([last.phase, last.listener, last.stateHash, last.resources, last.drained, last.cut, last.refused], ['seal', 'grader', receipt.stateHash, receipt.resources, true, 0, 0]);
  assert.equal(log.entries.filter(entry => entry.phase === 'seal').length, 1);
  assert.equal(activityRequests(log.entries).orphans, 0);

  // The hash follows from the pages, whatever their size, and the pages are the list as it was.
  const paged = await resources(grader);
  assert.ok(paged.pages >= 3);
  assert.equal(sha256(JSON.stringify(paged.value)), receipt.stateHash);
  assert.deepEqual(paged.value, before.value);
  const accounts = (await grader('GET', '/grader/v1/seal/resources?type=microsoft.storage/storageaccounts')).json;
  assert.deepEqual([accounts.count, accounts.value[0].name], [1, 'sealedstore01']);
  for (const [query, status] of [['resources?limit=0', 400], ['resources?after=nothing', 409], ['activity?limit=0', 400], ['activity?after=-1', 400]]) assert.equal((await grader('GET', `/grader/v1/seal/${query}`)).status, status, query);

  // Every listener refuses reads and writes, also the routes it answered with 404 or 403 before.
  let refused = 0;
  for (const [name, port] of Object.entries(ports)) {
    if (name === 'grader') continue;
    for (const [method, path] of [['GET', '/_globalstack/health'], ['PUT', groupPath('too-late')], ['GET', '/grader/v1/seal']]) {
      const answer = await call(port, method, path, { headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, ...(method === 'PUT' ? { body: '{"location":"eastus"}' } : {}) });
      assert.deepEqual([answer.status, answer.json?.error.code], [503, 'Sealed'], `${name} ${method} ${path}`);
      refused += 1;
    }
  }
  // A child process, so that this file sends nothing read from disk: it trusts the certificate by its path.
  const probe = `require('node:https').get({ host: '127.0.0.1', port: ${tls.port}, path: '/_globalstack/health', agent: false }, r => { r.resume(); process.stdout.write(String(r.statusCode)); })`;
  const { stdout } = await promisify(execFile)(process.execPath, ['-e', probe], { env: { ...process.env, NODE_EXTRA_CA_CERTS: join(directory, 'globalstack-local.crt') }, timeout: 20000 });
  assert.equal(stdout, '503');
  refused += 1;
  assert.ok(refused > 40);

  // They are counted in the summary. The receipt, the frozen copy, the live log and the state are as they were.
  const later = (await grader('GET', '/grader/v1/summary')).json;
  assert.deepEqual([later.seal.refused, later.activity.count, later.activity.head], [refused, receipt.count, receipt.head]);
  assert.deepEqual((await activity(grader, '/grader/v1/activity')).entries, log.entries);
  assert.deepEqual((await activity(grader)).entries, log.entries);
  assert.deepEqual((await grader('GET', '/grader/v1/resources')).json, before);
  for (const method of ['POST', 'GET']) {
    const again = await grader(method, '/grader/v1/seal');
    assert.deepEqual([again.status, again.text], [200, sealed.text]);
  }
  assert.equal((await grader('POST', '/grader/v1/seal?drainMs=x')).status, 400);
});

test('a resource nested to the request limit is sealed, and pages by size hash to the receipt', { timeout: 60000 }, async t => {
  const { ports, arm, grader } = await start(t);
  assert.equal((await arm('PUT', groupPath('sealed'), { location: 'eastus' })).status, 201);
  const deep = await call(ports.arm, 'PUT', accountPath('deepstore01'), { headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
    body: `{"location":"eastus","kind":"StorageV2","sku":{"name":"Standard_LRS"},"properties":{"nested":${'['.repeat(126)}${']'.repeat(126)}}}` });
  assert.ok(deep.status < 300, deep.text);
  const receipt = (await grader('POST', '/grader/v1/seal')).json;
  const items = [];
  let after = null, pages = 0;
  do {
    const page = (await grader('GET', `/grader/v1/seal/resources?maxBytes=100${after ? `&after=${after}` : ''}`)).json;
    items.push(...page.value);
    after = page.nextAfter;
    pages += 1;
  } while (after !== null);
  assert.deepEqual([pages, receipt.resources, sha256(JSON.stringify(items))], [2, 2, receipt.stateHash]);
});

test('a request still open when the drain time ends is cut off and recorded before the seal, also in the middle of its body', { timeout: 60000 }, async t => {
  const { ports, arm, grader, alive } = await start(t);
  assert.equal((await arm('PUT', groupPath('kept'), { location: 'eastus' })).status, 201);
  assert.equal((await delay(grader, 3000)).status, 200);
  const held = arm('PUT', groupPath('held'), { location: 'eastus' }).then(answer => answer.status, () => 'cut');
  await inFlight(grader, 1);
  const first = await grader('POST', '/grader/v1/seal?drainMs=200');
  assert.equal(first.status, 200, first.text);
  assert.deepEqual([first.json.drained, first.json.cut, await held], [false, 1, 'cut']);
  const log = await activity(grader);
  const { requests, orphans } = activityRequests(log.entries);
  assert.deepEqual([orphans, requests.map(request => [request.path, request.completed, request.status])], [0, [[groupPath('kept'), true, 201], [groupPath('held'), true, 0]]]);
  assert.deepEqual(log.entries.slice(-2).map(entry => [entry.phase, entry.status ?? null, entry.cut ?? null]), [['completion', 0, null], ['seal', null, 1]]);
  // The handler of the held request never ran, before the seal or after it.
  await pause(3000);
  assert.deepEqual((await grader('GET', '/grader/v1/resources')).json.value.map(item => item.name), ['kept']);

  assert.equal((await grader('POST', '/grader/v1/reset?faults=clear')).status, 200);
  const upload = net.connect(ports.arm, '127.0.0.1');
  upload.on('error', () => {});
  await once(upload, 'connect');
  upload.write(`PUT ${groupPath('half')} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer globalstack-local-token\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{`);
  await inFlight(grader, 1);
  const second = (await grader('POST', '/grader/v1/seal?drainMs=0')).json;
  assert.deepEqual([second.drained, second.cut, second.resources], [false, 1, 0]);
  await pause(200);
  assert.ok(alive());
});

test('a request that ends inside the drain time keeps its answer, and seal, reset and restore exclude each other', { timeout: 60000 }, async t => {
  const { ports, arm, grader } = await start(t);
  assert.equal((await arm('PUT', groupPath('saved'), { location: 'eastus' })).status, 201);
  assert.equal((await grader('PUT', '/grader/v1/snapshots/start')).status, 201);
  assert.equal((await delay(grader, 2000)).status, 200);
  const slow = arm('PUT', groupPath('slow'), { location: 'eastus' });
  await inFlight(grader, 1);
  const sealing = grader('POST', '/grader/v1/seal');
  while (await lifecycle(grader) === 'open') await pause(5);
  assert.equal(await lifecycle(grader), 'sealing');
  for (const [method, path] of [['POST', '/grader/v1/reset'], ['POST', '/grader/v1/snapshots/start/restore'], ['PUT', '/grader/v1/snapshots/start'], ['POST', '/grader/v1/seal']]) {
    const loser = await grader(method, path);
    assert.deepEqual([loser.status, loser.json.error.code], [409, 'SealInProgress'], path);
  }
  assert.equal((await grader('GET', '/grader/v1/seal')).status, 404);
  assert.equal((await call(ports.blob, 'GET', '/_globalstack/health')).json.error.code, 'Sealed');
  const receipt = (await sealing).json;
  assert.deepEqual([receipt.drained, receipt.cut, receipt.refused, (await slow).status], [true, 0, 1, 201]);
  const completed = activityRequests((await activity(grader)).entries).requests.at(-1);
  assert.deepEqual([completed.path, completed.status], [groupPath('slow'), 201]);
  assert.deepEqual((await resources(grader)).value.map(item => item.name), ['saved', 'slow']);

  // Both ways back to an open instance start a new chain, which can be sealed again.
  let chainId = receipt.chainId;
  for (const [path, stored] of [['/grader/v1/reset?faults=clear', []], ['/grader/v1/snapshots/start/restore', ['saved']]]) {
    const changed = await grader('POST', path);
    assert.equal(changed.status, 200, changed.text);
    const summary = (await grader('GET', '/grader/v1/summary')).json;
    assert.deepEqual([summary.lifecycle, summary.seal, (await grader('GET', '/grader/v1/seal')).status, (await grader('GET', '/grader/v1/seal/activity')).status], ['open', null, 404, 409]);
    assert.notEqual(summary.activity.chainId, chainId);
    assert.equal((await arm('PUT', groupPath('again'), { location: 'eastus' })).status, 201);
    const next = (await grader('POST', '/grader/v1/seal')).json;
    assert.equal(next.chainId, summary.activity.chainId);
    assert.deepEqual((await resources(grader)).value.map(item => item.name), ['again', ...stored]);
    chainId = next.chainId;
  }
});

test('what a held resource becomes after the seal shows in the live list and not in the frozen one', { timeout: 60000 }, async t => {
  const { arm, grader } = await start(t);
  assert.equal((await arm('PUT', groupPath('sealed'), { location: 'eastus' })).status, 201);
  await grader('PUT', '/grader/v1/faults', { rules: [{ match: { listener: 'arm', resourceType: 'Microsoft.Storage/storageAccounts' }, effect: { type: 'slowProvisioning', durationMs: 3000 } }] });
  assert.ok((await arm('PUT', accountPath('heldstore01'), { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } })).status < 300);
  const receipt = (await grader('POST', '/grader/v1/seal')).json;
  const state = async route => (await grader('GET', `/grader/v1/${route}?type=Microsoft.Storage/storageAccounts`)).json.value[0].provisioningState;
  const frozen = await state('seal/resources');
  assert.notEqual(frozen, 'Succeeded');
  for (let attempt = 0; attempt < 100 && await state('resources') !== 'Succeeded'; attempt += 1) await pause(50);
  assert.deepEqual([await state('resources'), await state('seal/resources')], ['Succeeded', frozen]);
  assert.equal(sha256(JSON.stringify((await resources(grader)).value)), receipt.stateHash);
});

test('the seal entry fits in a full log', { timeout: 60000 }, async t => {
  const { ports, grader } = await start(t, { GLOBALSTACK_GRADER_ACTIVITY_LIMIT: '6' });
  const statuses = [];
  for (let index = 0; index < 4; index += 1) statuses.push((await call(ports.arm, 'GET', '/_globalstack/health')).status);
  assert.deepEqual(statuses, [200, 200, 503, 503]);
  const receipt = (await grader('POST', '/grader/v1/seal')).json, log = await activity(grader);
  assert.deepEqual([receipt.count, log.entries.length, log.dropped, log.entries.at(-1).phase], [5, 5, 0, 'seal']);

  // At the byte limit too: the largest counts still take less than the room kept for the entry.
  const full = createActivityLog({ maxBytes: 65536 });
  for (let room = full.admit(4000); room !== null; room = full.admit(4000)) {
    const { seq } = full.arrive({ listener: 'arm', method: 'GET', path: `/${'a'.repeat(2047)}`, room });
    full.complete({ arrival: seq, listener: 'arm', status: 200, resourceId: 'r'.repeat(12000) });
  }
  const bytes = full.summary().bytes, most = Number.MAX_SAFE_INTEGER;
  full.seal({ stateHash: 'f'.repeat(64), resources: most, drained: false, cut: most, refused: most });
  assert.ok(full.summary().bytes - bytes < 4096 && full.summary().bytes <= 65536);
});

test('the other grader routes work on a sealed instance and add nothing to its chain', { timeout: 60000 }, async t => {
  const { arm, grader } = await start(t);
  assert.equal((await arm('PUT', groupPath('sealed'), { location: 'eastus' })).status, 201);
  const sealed = await grader('POST', '/grader/v1/seal'), before = await activity(grader, '/grader/v1/activity');
  assert.equal((await delay(grader, 1)).status, 200);
  for (const [method, path, status] of [['GET', '/grader/v1/faults', 200], ['DELETE', '/grader/v1/faults', 200], ['PUT', '/grader/v1/snapshots/after', 201], ['PUT', '/grader/v1/snapshots/after', 200],
    ['GET', '/grader/v1/snapshots', 200], ['DELETE', '/grader/v1/snapshots/after', 200], ['GET', '/grader/v1/resources', 200], ['GET', '/grader/v1/summary', 200], ['POST', '/grader/v1/snapshots/after/restore', 404]]) {
    const answer = await grader(method, path);
    assert.equal(answer.status, status, `${method} ${path}: ${answer.text}`);
  }
  for (const route of ['/grader/v1/activity', '/grader/v1/seal/activity']) assert.deepEqual(await activity(grader, route), before);
  assert.equal((await grader('GET', '/grader/v1/seal')).text, sealed.text);
});

test('a log that drops its oldest entries is sealed with the entries it kept', { timeout: 60000 }, async t => {
  const { ports, grader } = await start(t, { GLOBALSTACK_GRADER_ACTIVITY_LIMIT: '3', GLOBALSTACK_GRADER_ACTIVITY_FULL: 'drop' });
  for (let index = 0; index < 5; index += 1) assert.equal((await call(ports.arm, 'GET', '/_globalstack/health')).status, 200);
  const receipt = (await grader('POST', '/grader/v1/seal')).json;
  const page = (await grader('GET', '/grader/v1/seal/activity')).json;
  assert.ok(verifyActivityPage(page));
  assert.deepEqual([page.count, page.dropped, page.entries.map(entry => entry.seq), page.entries.at(-1).phase], [11, 8, [9, 10, 11], 'seal']);
  assert.deepEqual([page.previousHash, page.head, receipt.head, receipt.count], [page.lastDroppedHash, page.entries.at(-1).hash, page.head, 11]);
  // In pages too, the first from the last dropped entry and the next from the page before.
  const first = (await grader('GET', '/grader/v1/seal/activity?limit=2')).json, second = (await grader('GET', `/grader/v1/seal/activity?limit=2&after=${first.nextAfter}`)).json;
  assert.ok(verifyActivityPage(first) && verifyActivityPage(second));
  assert.deepEqual([first.previousHash, second.previousHash, second.nextAfter], [page.lastDroppedHash, first.entries.at(-1).hash, null]);
});

test('a sealed log takes no more entries, and what a handler adds to its fault list later does not reach the chain', () => {
  const log = createActivityLog(), faults = [{ rule: 'a', effect: 'delay' }];
  const { seq } = log.arrive({ listener: 'arm', method: 'GET', path: '/a' });
  log.complete({ arrival: seq, listener: 'arm', status: 0, faults });
  const { entry, page } = log.seal({ stateHash: 'x' });
  faults.push({ rule: 'b', effect: 'slowProvisioning' });
  assert.ok(verifyActivityPage(page()));
  assert.throws(() => log.arrive({ listener: 'arm', method: 'GET', path: '/b' }), /sealed/);
  log.restart();
  log.mark({ method: 'POST', path: '/grader/v1/reset', status: 200, operation: 'reset' });
  assert.deepEqual([page().head, page().count, log.summary().count], [entry.hash, 3, 1]);
});

/** A grader over one plain listener whose handler the test controls. */
async function inProcess(t, handler) {
  const store = new ResourceStore(), agent = http.createServer(handler);
  const grader = createGrader({ settings: graderSettings({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token }), store: () => store,
    reset: { notReset: () => [], run: async restartLog => { store.resourceGroups.clear(); restartLog(); return {}; } } });
  grader.instrument('arm', agent);
  for (const each of [agent, grader.server]) {
    await new Promise(resolve => each.listen(0, '127.0.0.1', resolve));
    t.after(() => { each.close(); each.closeAllConnections(); });
  }
  const send = (method, path) => call(grader.server.address().port, method, path, { headers: { authorization: `Bearer ${token}` } });
  return { store, agent, send, port: agent.address().port };
}

test('a handler that writes after its request was cut off changes the live state and not the frozen one', async t => {
  let release, wrote;
  const written = new Promise(resolve => { wrote = resolve; });
  const { store, send, port } = await inProcess(t, async (req, res) => {
    await new Promise(resolve => { release = resolve; });
    store.putResourceGroup(subscriptionId, 'late', { location: 'eastus' });
    [...store.resourceGroups.values()].find(item => item.name === 'early').tags.changed = 'yes';
    res.end('{}');
    wrote();
  });
  store.putResourceGroup(subscriptionId, 'early', { location: 'eastus', tags: { changed: 'no' } });
  const request = call(port, 'PUT', '/late').catch(() => 'cut');
  await inFlight(send, 1);
  const sealed = await send('POST', '/grader/v1/seal?drainMs=0');
  assert.deepEqual([sealed.json.cut, sealed.json.resources, await request], [1, 1, 'cut']);
  const read = async route => (await send('GET', `/grader/v1/${route}`)).json.value.map(item => [item.name, item.tags.changed]);
  release();
  await written;
  assert.deepEqual(await read('resources'), [['early', 'yes'], ['late', undefined]]);
  assert.deepEqual(await read('seal/resources'), [['early', 'no']]);
  assert.equal(sha256(JSON.stringify((await resources(send)).value)), sealed.json.stateHash);
  assert.equal((await send('GET', '/grader/v1/seal')).text, sealed.text);
  assert.deepEqual((await activity(send, '/grader/v1/activity')).entries, (await activity(send)).entries);
});

test('a seal whose cut requests are not recorded in time fails, and only a reset opens the instance again', async t => {
  const { agent, send, port } = await inProcess(t, () => {});
  // A connection that never reports that it closed.
  const socket = Object.assign(new EventEmitter(), { destroy() {} });
  agent.listeners('request')[0].call(agent, { method: 'GET', url: '/held', headers: {}, socket }, { headersSent: false, end() {} });
  await inFlight(send, 1);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const failed = await send('POST', '/grader/v1/seal?drainMs=0');
    assert.deepEqual([failed.status, failed.json.error.code], [500, 'SealFailed']);
    assert.equal(await lifecycle(send), 'sealing');
    assert.equal((await send('GET', '/grader/v1/seal')).status, 404);
    assert.equal((await call(port, 'GET', '/')).json.error.code, 'Sealed');
  }
  assert.equal((await send('POST', '/grader/v1/reset')).status, 200);
  assert.equal(await lifecycle(send), 'open');
  assert.equal((await send('POST', '/grader/v1/seal')).json.cut, 0);
});

test('a resource list that cannot be serialised fails the seal, and a reset recovers the instance', async t => {
  const { store, send, port } = await inProcess(t, (req, res) => res.end('{}'));
  assert.equal((await send('POST', '/grader/v1/seal')).json.stateHash, sha256('[]'));
  assert.equal((await send('POST', '/grader/v1/reset')).status, 200);
  store.putResourceGroup(subscriptionId, 'odd', { location: 'eastus' });
  [...store.resourceGroups.values()][0].tags.size = 1n;
  const failed = await send('POST', '/grader/v1/seal');
  assert.deepEqual([failed.status, failed.json.error.code, await lifecycle(send)], [500, 'SealFailed', 'sealing']);
  assert.equal((await send('GET', '/grader/v1/activity')).json.count, 1);
  assert.equal((await call(port, 'GET', '/')).status, 503);
  assert.equal((await send('POST', '/grader/v1/reset')).status, 200);
  assert.equal((await call(port, 'GET', '/')).status, 200);
  const sealed = await send('POST', '/grader/v1/seal');
  assert.deepEqual([sealed.status, sealed.json.count, sealed.json.resources], [200, 4, 0]);
});

test('a seal sent while a reset runs is refused', async t => {
  let finish;
  const store = new ResourceStore();
  const { server: listener } = createGrader({ settings: graderSettings({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token }), store: () => store,
    reset: { notReset: () => [], run: restartLog => new Promise(resolve => { finish = () => { restartLog(); resolve({}); }; }) } });
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => { listener.close(); listener.closeAllConnections(); });
  const send = (method, path) => call(listener.address().port, method, path, { headers: { authorization: `Bearer ${token}` } });
  // Also from a sealed instance, where a repeated seal otherwise answers with the receipt.
  for (const before of ['open', 'sealed']) {
    if (before === 'sealed') assert.equal((await send('POST', '/grader/v1/seal')).status, 200);
    finish = null;
    const reset = send('POST', '/grader/v1/reset');
    while (!finish) await pause(5);
    const loser = await send('POST', '/grader/v1/seal');
    assert.deepEqual([loser.status, loser.json.error.code], [409, 'ResetInProgress'], before);
    finish();
    assert.equal((await reset).status, 200);
    assert.equal(await lifecycle(send), 'open');
  }
});
