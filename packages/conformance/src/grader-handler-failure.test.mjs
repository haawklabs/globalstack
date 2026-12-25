import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crashExitCode } from '../../../apps/emulator/crash.mjs';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { activityRequests, createActivityLog, verifyActivityPage } from '../../../apps/emulator/grader.mjs';
import { createDatabricksWorkspaceServer } from '../../azure-data-plane/src/databricks-workspace.mjs';

const token = 'grader-fail-'.padEnd(40, 'x');
const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));
const failing = new URL('./support/failing-handler.mjs', import.meta.url).href;
const randomPorts = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
const withGrader = { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** One request on its own connection: { status, headers, text }, or { cut, status, text } when the connection ended first. */
function send(port, path, { method = 'GET', headers = {}, body, transport = http, ...options } = {}) {
  return new Promise(resolve => {
    let status = null, text = '';
    const cut = () => resolve({ cut: true, status, text });
    const request = transport.request({ port, host: '127.0.0.1', path, method, headers, agent: false, ...options }, response => {
      status = response.statusCode;
      response.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('error', cut).on('end', () => resolve({ status, headers: response.headers, text }));
    });
    request.on('error', cut);
    request.end(body);
  });
}

async function start(t, extra = withGrader) {
  const child = fork(server, [], { silent: true, execArgv: ['--import', failing], env: { PATH: process.env.PATH, HOME: process.env.HOME, ...randomPorts, ...extra } });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdout.resume();
  const exited = once(child, 'close');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  const ready = await Promise.race([once(child, 'message').then(([message]) => message), exited.then(() => null)]);
  assert.equal(ready?.type, 'ready', stderr);
  const { ports } = ready;
  const grader = async (method, path) => JSON.parse((await send(ports.grader, `/grader/v1/${path}`, { method, headers: { authorization: `Bearer ${token}` } })).text);
  const fail = (way, options = {}) => send(ports.appConfiguration, `/${way}`, { ...options, headers: { 'x-fail': way } });
  /** Every request to a path below `/`, with its completion; the chain has to verify and complete each at most once. */
  const requests = async (route = 'activity') => {
    const page = await grader('GET', route);
    assert.ok(verifyActivityPage(page));
    const { requests: list, orphans } = activityRequests(page.entries);
    assert.equal(orphans, 0);
    return list;
  };
  const failures = () => stderr.split('\n').filter(line => line.startsWith('[globalstack] handler failed ')).map(line => JSON.parse(line.slice(29)));
  return { ports, tls: ready.tls, grader, fail, requests, failures, stderr: () => stderr, exited, alive: () => child.exitCode === null && !child.signalCode };
}

const outcomes = list => list.map(({ path, completed, status, handlerFailed }) => [path, completed, status, handlerFailed]);
const internalError = { error: { code: 'InternalError', message: 'The request could not be completed.' } };

test('a handler that throws or rejects before it answers gets a recorded 500, and the emulator goes on', { timeout: 120000 }, async t => {
  const { ports, grader, fail, requests, failures, stderr, alive } = await start(t);
  assert.equal((await grader('GET', 'summary')).activity.handlerFailed, 0);
  for (const way of ['thrown', 'rejected']) {
    const answer = await fail(way);
    assert.equal(answer.status, 500);
    assert.deepEqual(JSON.parse(answer.text), internalError);
    assert.equal(answer.headers['content-encoding'], undefined);
  }
  assert.ok(alive());
  assert.equal((await send(ports.appConfiguration, '/served')).status, 401);
  const list = await requests();
  assert.deepEqual(outcomes(list), [['/thrown', true, 500, true], ['/rejected', true, 500, true], ['/served', true, 401, undefined]]);
  const { activity } = await grader('GET', 'summary');
  assert.deepEqual([activity.handlerFailed, activity.arrived, activity.completed, activity.inFlight], [2, 3, 3, 0]);
  // One line for each, naming the arrival; text from the error cannot start a line of its own.
  assert.deepEqual(failures().map(({ seq, listener }) => [seq, listener]), list.slice(0, 2).map(({ seq }) => [seq, 'appConfiguration']));
  assert.doesNotMatch(stderr(), /^\[globalstack\] crash/m);
  // A new chain counts from zero.
  await grader('POST', 'reset');
  assert.equal((await grader('GET', 'summary')).activity.handlerFailed, 0);
});

test('a small body that makes a real handler throw is answered 500 and recorded', { timeout: 120000 }, async t => {
  const { ports, grader, requests, alive } = await start(t);
  const call = (path, method, body) => send(ports.search, `${path}?api-version=2024-07-01`, { method, body: JSON.stringify(body),
    headers: { host: 'failing.search.windows.net', authorization: 'Bearer globalstack-local-token', 'api-key': 'globalstack-local-key', 'content-type': 'application/json' } });
  const base = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/failing';
  const arm = (path, version, body) => send(ports.arm, `${path}?api-version=${version}`, { method: 'PUT', body: JSON.stringify(body), headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' } });
  assert.equal((await arm(base, '2022-09-01', { location: 'eastus' })).status, 201);
  const service = await arm(`${base}/providers/Microsoft.Search/searchServices/failing`, '2023-11-01', { location: 'eastus', sku: { name: 'basic' }, properties: {} });
  assert.ok(service.status < 300, service.text);
  const index = await call("/indexes('docs')", 'PUT', { name: 'docs', fields: [{ name: 'id', type: 'Edm.String', key: true }] });
  assert.equal(index.status, 201, index.text);
  const answer = await call("/indexes('docs')/docs/search.index", 'POST', { value: [null] });
  assert.deepEqual([answer.status, answer.text], [500, JSON.stringify(internalError)]);
  assert.ok(alive());
  assert.equal((await call("/indexes('docs')/docs/count", 'GET')).status, 200);
  assert.deepEqual((await requests()).filter(item => item.handlerFailed).map(({ listener, status }) => [listener, status]), [['search', 500]]);
  assert.equal((await grader('GET', 'summary')).activity.handlerFailed, 1);
});

test('a failure after the answer started, or with the client gone, ends the connection and is recorded once', { timeout: 120000 }, async t => {
  const { grader, fail, requests, failures, alive } = await start(t);
  assert.deepEqual(await fail('started'), { cut: true, status: 206, text: 'part' });
  assert.deepEqual(await fail('gone'), { cut: true, status: null, text: '' });
  assert.deepEqual(outcomes(await requests()), [['/started', true, 206, true], ['/gone', true, 0, true]]);
  assert.equal((await grader('GET', 'summary')).activity.handlerFailed, 2);
  // The completion is in the chain before these fail and stays as it is; a marker names the arrival.
  assert.equal((await fail('finished')).text, 'done');
  await fail('closed', { signal: AbortSignal.timeout(200) });
  for (let tries = 0; failures().length < 4 && tries < 200; tries += 1) await pause(20);
  assert.ok(alive());
  const list = await requests();
  const markers = list.filter(item => item.listener === 'grader'), sent = list.filter(item => item.listener !== 'grader');
  assert.deepEqual(outcomes(sent.slice(2)), [['/finished', true, 200, undefined], ['/closed', true, 0, undefined]]);
  assert.deepEqual(markers.map(item => [item.operation, item.arrival]), sent.slice(2).map(({ seq }) => ['GlobalStack/grader/handlerFailed', seq]));
  assert.deepEqual(failures().map(({ seq }) => seq), sent.map(({ seq }) => seq));
  const { activity } = await grader('GET', 'summary');
  assert.deepEqual([activity.handlerFailed, activity.completed, activity.inFlight], [4, 4, 0]);
});

test('a failure on every HTTP listener reaches the completion of its request', { timeout: 120000 }, async t => {
  const { ports, grader, requests, alive } = await start(t);
  const { grader: _, ...agentPorts } = ports;
  for (const [name, port] of Object.entries(agentPorts)) assert.equal((await send(port, `/${name}`, { headers: { 'x-fail': 'rejected' } })).status, 500, name);
  assert.ok(alive());
  const names = Object.keys(agentPorts), list = await requests();
  assert.deepEqual(list.map(item => item.listener), names);
  assert.deepEqual(outcomes(list), names.map(name => [`/${name}`, true, 500, true]));
  const { activity } = await grader('GET', 'summary');
  assert.deepEqual([activity.handlerFailed, activity.arrived, activity.completed], [names.length, names.length, names.length]);
});

test('the Databricks listener hands back the promise of its handler', async () => {
  const [handler] = createDatabricksWorkspaceServer({ handle: async () => { throw new Error('defect'); } }).listeners('request');
  await assert.rejects(handler({ headers: { host: 'localhost' } }, {}), /defect/);
});

test('a late failure adds a marker only while the log is open and has room', () => {
  const log = createActivityLog({ limit: 5 }), room = log.admit(2);
  const { seq } = log.arrive({ listener: 'arm', method: 'GET', path: '/a', room });
  log.complete({ arrival: seq, listener: 'arm', status: 200 });
  // Two entries held, two promised to an open request and one kept for the seal: no room is left.
  const open = log.arrive({ listener: 'arm', method: 'GET', path: '/b', room: log.admit(2) });
  log.handlerFailure(seq, true);
  assert.deepEqual([log.summary().count, log.summary().handlerFailed], [3, 1]);
  log.complete({ arrival: open.seq, listener: 'arm', status: 200 });
  log.seal({ stateHash: 'x' });
  log.handlerFailure(open.seq, true);
  assert.deepEqual([log.summary().count, log.summary().handlerFailed], [5, 2]);
  assert.ok(verifyActivityPage(log.page()));
});

test('two failing requests queued on one connection are both answered and recorded', { timeout: 120000 }, async t => {
  const { ports, grader, requests } = await start(t);
  const socket = net.connect(ports.appConfiguration, '127.0.0.1');
  t.after(() => socket.destroy());
  let text = '';
  socket.setEncoding('utf8').on('data', chunk => { text += chunk; });
  // The second fails first, while its answer still waits behind the first.
  socket.write(['rejected', 'thrown'].map(way => `GET /${way} HTTP/1.1\r\nHost: localhost\r\nx-fail: ${way}\r\n\r\n`).join(''));
  for (let tries = 0; text.split('"InternalError"').length < 3 && tries < 200; tries += 1) await pause(20);
  assert.equal(text.match(/HTTP\/1\.1 500 /g)?.length, 2, text);
  assert.deepEqual(outcomes(await requests()), [['/rejected', true, 500, true], ['/thrown', true, 500, true]]);
  assert.equal((await grader('GET', 'summary')).activity.handlerFailed, 2);
});

test('a failure on the HTTPS listener and one after an injected delay are recorded too', { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-handler-failure-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { ports, tls, requests, alive } = await start(t, { ...withGrader, GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: directory });
  const secure = await send(tls.port, '/secure', { transport: https, rejectUnauthorized: false, headers: { host: 'any.vault.localhost', 'x-fail': 'rejected' } });
  assert.deepEqual([secure.status, secure.text], [500, JSON.stringify(internalError)]);
  const plan = await send(ports.grader, '/grader/v1/faults', { method: 'PUT', headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ seed: 1, rules: [{ id: 'wait', match: { listener: 'keyVault' }, effect: { type: 'delay', ms: 20 } }] }) });
  assert.equal(plan.status, 200, plan.text);
  assert.equal((await send(ports.keyVault, '/delayed', { headers: { 'x-fail': 'thrown' } })).status, 500);
  assert.ok(alive());
  const list = await requests();
  assert.deepEqual(list.map(item => item.listener), ['arm', 'keyVault']);
  assert.deepEqual(outcomes(list), [['/secure', true, 500, true], ['/delayed', true, 500, true]]);
  assert.deepEqual(list[1].faults, [{ rule: 'wait', effect: 'delay' }]);
});

test('a handler that fails while a seal waits for it is in the frozen log', { timeout: 120000 }, async t => {
  const { grader, fail, requests } = await start(t);
  const slow = fail('slow');
  for (let tries = 0; (await grader('GET', 'summary')).activity.inFlight !== 1 && tries < 200; tries += 1) await pause(5);
  const receipt = await grader('POST', 'seal?drainMs=20000');
  assert.deepEqual([receipt.drained, receipt.cut, (await slow).status], [true, 0, 500]);
  assert.deepEqual(outcomes(await requests('seal/activity')), [['/slow', true, 500, true]]);
});

test('a handler that a reset left behind and that fails later is not counted in the new chain', { timeout: 120000 }, async t => {
  const { grader, fail, requests, failures, alive } = await start(t);
  const slow = fail('slow');
  for (let tries = 0; (await grader('GET', 'summary')).activity.inFlight !== 1 && tries < 200; tries += 1) await pause(5);
  assert.equal((await grader('POST', 'reset')).interruptedRequests, 1);
  assert.equal((await slow).cut, true);
  for (let tries = 0; failures().length < 1 && tries < 500; tries += 1) await pause(20);
  assert.equal(failures().length, 1);
  assert.ok(alive());
  assert.equal((await grader('GET', 'summary')).activity.handlerFailed, 0);
  assert.deepEqual((await requests()).filter(item => item.listener !== 'grader'), []);
});

test('an error in a timer still ends the process with the crash record', { timeout: 120000 }, async t => {
  const { fail, exited, stderr } = await start(t);
  await fail('timer');
  assert.equal((await exited)[0], crashExitCode);
  assert.match(stderr(), /^\[globalstack\] crash \{"kind":"uncaughtException".*"activity":\{"chainId"/m);
  assert.doesNotMatch(stderr(), /handler failed/);
});

test('without a grader a failing handler still ends the process with the crash record', { timeout: 120000 }, async t => {
  for (const [way, kind] of [['thrown', 'uncaughtException'], ['rejected', 'unhandledRejection']]) {
    const { fail, exited, stderr } = await start(t, {});
    assert.equal((await fail(way)).cut, true);
    assert.equal((await exited)[0], crashExitCode, way);
    assert.match(stderr(), new RegExp(`^\\[globalstack\\] crash \\{"kind":"${kind}".*"activity":null`, 'm'));
  }
});
