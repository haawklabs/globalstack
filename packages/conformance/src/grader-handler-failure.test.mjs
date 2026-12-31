import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crashExitCode } from '../../../apps/emulator/crash.mjs';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { activityRequests, createActivityLog, verifyActivityPage } from '../../../apps/emulator/grader.mjs';
import { createDatabricksWorkspaceServer } from '../../azure-data-plane/src/databricks-workspace.mjs';
import { createEntraAuthority } from '../../azure-data-plane/src/entra-authority.mjs';
import { createGraphHandler } from '../../azure-data-plane/src/entra-graph.mjs';
import { createImdsServer } from '../../azure-data-plane/src/imds-server.mjs';
import { createSasToken } from '../../azure-data-plane/src/iot-hub-router.mjs';
import { generateLocalCertificate } from '../../azure-data-plane/src/iot-hub-mqtt.mjs';
import { fixedPorts } from './support/fixed-ports.mjs';

const token = 'grader-fail-'.padEnd(40, 'x');
const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));
const failing = new URL('./support/failing-handler.mjs', import.meta.url).href;
const randomPorts = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
const withGrader = { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** One request on its own connection: { status, headers, text }, or { cut, status, text } when the connection ended first. */
function send(port, path, { method = 'GET', headers = {}, body, ...options } = {}) {
  return new Promise(resolve => {
    let status = null, text = '';
    const cut = () => resolve({ cut: true, status, text });
    const request = http.request({ port, host: '127.0.0.1', path, method, headers, agent: false, ...options }, response => {
      status = response.statusCode;
      response.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('error', cut).on('end', () => resolve({ status, headers: response.headers, text }));
    });
    request.on('error', cut);
    request.end(body);
  });
}

async function start(t, extra = withGrader) {
  const child = fork(server, [], { silent: true, execArgv: ['--import', failing], env: await fixedPorts({ PATH: process.env.PATH, HOME: process.env.HOME, ...randomPorts, ...extra }) });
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

/** Sends one message to a process that trusts the certificate in `certificateFile`, and returns its answer. */
async function overTls(t, certificateFile, message) {
  const child = fork(fileURLToPath(new URL('./support/https-client.mjs', import.meta.url)), [], { env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_EXTRA_CA_CERTS: certificateFile } });
  t.after(() => { child.kill('SIGKILL'); });
  child.send(message);
  const [answer] = await once(child, 'message');
  assert.equal(answer.error, undefined);
  return answer;
}

async function inFlight(grader) {
  for (let tries = 0; (await grader('GET', 'summary')).activity.inFlight !== 1; tries += 1) { assert.ok(tries < 500); await pause(5); }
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
  const { chainId } = activity;
  assert.deepEqual(failures().map(line => line.chainId), [chainId, chainId]);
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
  assert.deepEqual(markers.map(item => [item.operation, item.arrival]), [...sent.slice(2).map(({ seq }) => ['GlobalStack/grader/handlerFailed', seq]),
    // The client of the last one left while its handler ran.
    ['GlobalStack/grader/lateWrite', sent[3].seq]]);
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

test('every listener gives back the promise of its own handler', { timeout: 120000 }, async t => {
  const { ports, stderr } = await start(t);
  // The portal answers without waiting for anything. Entra and Graph sit behind a handler of their own, checked below.
  const { grader: _, portal, ...agentPorts } = ports, names = Object.keys(agentPorts);
  for (const name of names) await send(agentPorts[name], `/${name}`, { headers: { host: 'localhost', 'x-watch': '1' } });
  for (let tries = 0; stderr().split('[test] returned').length <= names.length && tries < 200; tries += 1) await pause(20);
  assert.deepEqual(stderr().match(/^\[test\] returned .*$/gm), names.map(name => `[test] returned /${name} true`));
});

test('Entra, Graph, IMDS and Databricks hand back the promise of the handler inside theirs', async t => {
  const authority = await createEntraAuthority({ tenantId: '11111111-1111-4111-8111-111111111111', subscriptionIds: ['00000000-0000-0000-0000-000000000000'] });
  t.after(() => authority.dispose());
  const res = () => ({ headersSent: false, setHeader() {}, writeHead() { return this; }, end() {} });
  for (const [name, handler] of [['entra', authority.handler()], ['graph', createGraphHandler({ authority })],
    ['imds', createImdsServer({ compute: null }).listeners('request')[0]]]) {
    assert.ok(handler({ method: 'GET', url: '/none', headers: {}, socket: {} }, res()) instanceof Promise, name);
  }
  const [handler] = createDatabricksWorkspaceServer({ handle: async () => { throw new Error('defect'); } }).listeners('request');
  await assert.rejects(handler({ headers: { host: 'localhost' } }, {}), /defect/);
});

test('a late failure adds a marker only while the log is open and has room', () => {
  const log = createActivityLog({ limit: 6 }), room = log.admit(2);
  const { seq } = log.arrive({ listener: 'arm', method: 'GET', path: '/a', room });
  log.complete({ arrival: seq, listener: 'arm', status: 200 });
  // Three entries held, two promised to an open request and one kept for the seal: no room is left.
  const open = log.arrive({ listener: 'arm', method: 'GET', path: '/b', room: log.admit(2) });
  log.handlerFailure(seq, true);
  assert.deepEqual([log.summary().count, log.summary().handlerFailed], [3, 1]);
  log.complete({ arrival: open.seq, listener: 'arm', status: 200 });
  log.seal({ stateHash: 'x' });
  log.handlerFailure(open.seq, true);
  assert.deepEqual([log.summary().count, log.summary().handlerFailed], [5, 2]);
  assert.ok(verifyActivityPage(log.page()));
});

test('whatever a handler throws, a bounded line with the arrival and the chain is written', { timeout: 120000 }, async t => {
  const { grader, fail, requests, failures, stderr, alive } = await start(t);
  const ways = ['null', 'string', 'opaque', 'bare', 'long'];
  for (const way of ways) assert.equal((await fail(way)).status, 500, way);
  assert.ok(alive());
  const { chainId, handlerFailed } = (await grader('GET', 'summary')).activity, list = await requests(), lines = failures();
  assert.equal(handlerFailed, ways.length);
  assert.deepEqual(lines.map(line => [line.chainId, line.seq, line.listener, Number.isNaN(Date.parse(line.at))]), list.map(({ seq }) => [chainId, seq, 'appConfiguration', false]));
  assert.deepEqual(lines.slice(0, 4).map(line => [line.message, line.stack]), [['null', ''], ['only text', ''], [null, null], [null, '']]);
  assert.deepEqual([lines[4].message.length, lines[4].stack.length], [1024, 4096]);
  assert.ok(stderr().split('\n').every(line => line.length < 6000));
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
  // The whole status line, without the reason phrase the second handler had set.
  assert.equal(text.match(/HTTP\/1\.1 500 Internal Server Error\r\n/g)?.length, 2, text);
  assert.deepEqual(outcomes(await requests()), [['/rejected', true, 500, true], ['/thrown', true, 500, true]]);
  assert.equal((await grader('GET', 'summary')).activity.handlerFailed, 2);
});

test('a failure on the HTTPS listener and one after an injected delay are recorded too', { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-handler-failure-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { ports, tls, requests, alive } = await start(t, { ...withGrader, GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: directory });
  const secure = await overTls(t, tls.certificateFile, { port: tls.port, method: 'GET', path: '/secure', headers: { host: 'any.vault.localhost', 'x-fail': 'rejected' } });
  assert.deepEqual([secure.status, secure.text], [500, JSON.stringify(internalError)]);
  const plan = await send(ports.grader, '/grader/v1/faults', { method: 'PUT', headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ seed: 1, rules: [{ id: 'wait', match: { listener: 'keyVault' }, effect: { type: 'delay', ms: 20 } }] }) });
  assert.equal(plan.status, 200, plan.text);
  assert.equal((await send(ports.keyVault, '/delayed', { headers: { 'x-fail': 'thrown' } })).status, 500);
  assert.ok(alive());
  const list = await requests();
  // The HTTPS listener hands a vault Host on to Key Vault, which is the listener recorded.
  assert.deepEqual(list.map(item => item.listener), ['keyVault', 'keyVault']);
  assert.deepEqual(outcomes(list), [['/secure', true, 500, true], ['/delayed', true, 500, true]]);
  assert.deepEqual(list[1].faults, [{ rule: 'wait', effect: 'delay' }]);
});

test('a handler that fails while a seal waits for it is in the frozen log', { timeout: 120000 }, async t => {
  const { grader, fail, requests } = await start(t);
  const slow = fail('slow');
  await inFlight(grader);
  const receipt = await grader('POST', 'seal?drainMs=20000');
  assert.deepEqual([receipt.drained, receipt.cut, (await slow).status], [true, 0, 500]);
  assert.deepEqual(outcomes(await requests('seal/activity')), [['/slow', true, 500, true]]);
});

test('a handler that a reset left behind and that fails later is not counted in the new chain', { timeout: 120000 }, async t => {
  const { grader, fail, requests, failures, alive } = await start(t);
  const { chainId } = (await grader('GET', 'summary')).activity;
  const slow = fail('slow');
  await inFlight(grader);
  assert.equal((await grader('POST', 'reset')).interruptedRequests, 1);
  assert.equal((await slow).cut, true);
  for (let tries = 0; failures().length < 1 && tries < 500; tries += 1) await pause(20);
  assert.deepEqual(failures().map(line => line.chainId), [chainId]);
  assert.ok(alive());
  assert.equal((await grader('GET', 'summary')).activity.handlerFailed, 0);
  assert.deepEqual((await requests()).filter(item => item.listener !== 'grader'), []);
});

test('a handler that fails after the seal is counted, and the sealed log stays as it is', { timeout: 120000 }, async t => {
  const { grader, fail, failures, alive } = await start(t);
  assert.equal((await fail('late')).text, 'done');
  const receipt = await grader('POST', 'seal?drainMs=0'), frozen = await grader('GET', 'seal/activity');
  assert.equal(failures().length, 0, 'the seal came first');
  assert.equal(receipt.unfinished, 1);
  for (let tries = 0; failures().length < 1 && tries < 500; tries += 1) await pause(20);
  assert.ok(alive());
  const { activity } = await grader('GET', 'summary');
  assert.deepEqual([activity.handlerFailed, activity.count, activity.head], [1, receipt.count, receipt.head]);
  assert.deepEqual([await grader('GET', 'seal/activity'), await grader('GET', 'activity'), await grader('GET', 'seal')], [frozen, frozen, receipt]);
  assert.deepEqual(frozen.entries.map(entry => entry.phase), ['arrival', 'completion', 'marker', 'seal']);
});

test('a handler that never settles is cut off by a seal and by a reset, and leaves nothing open', { timeout: 120000 }, async t => {
  const { ports, grader, fail, requests, failures, alive } = await start(t);
  const sealed = fail('never');
  await inFlight(grader);
  const receipt = await grader('POST', 'seal?drainMs=0');
  assert.deepEqual([receipt.cut, receipt.drained, (await sealed).cut], [1, false, true]);
  const [cut, marker] = await requests('seal/activity');
  assert.deepEqual([outcomes([cut]), marker.arrival, marker.unfinished, receipt.unfinished], [[['/never', true, 0, undefined]], cut.seq, true, 1]);
  assert.equal((await grader('GET', 'summary')).activity.inFlight, 0);
  assert.equal((await grader('POST', 'reset')).interruptedRequests, 0);
  const left = fail('never');
  await inFlight(grader);
  assert.equal((await grader('POST', 'reset')).interruptedRequests, 1);
  assert.equal((await left).cut, true);
  assert.equal((await send(ports.appConfiguration, '/served')).status, 401);
  await pause(500);
  assert.ok(alive());
  const { activity } = await grader('GET', 'summary');
  assert.deepEqual([activity.arrived, activity.completed, activity.inFlight, activity.handlerFailed, failures().length], [1, 1, 0, 0, 0]);
});

const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/contained';
const armCaller = ports => (method, path, version, body) => send(ports.arm, `${path}?api-version=${version}`, { method, body: body && JSON.stringify(body),
  headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' } });

test('an API Management diagnostic setting with a broken log list is refused, and the gateway goes on', { timeout: 120000 }, async t => {
  const { ports, alive, stderr } = await start(t), arm = armCaller(ports);
  const service = `${group}/providers/Microsoft.ApiManagement/service/contained`, version = '2024-05-01';
  const put = async (path, api, body) => { const answer = await arm('PUT', path, api, body); assert.ok(answer.status < 300, answer.text); };
  await put(group, '2022-09-01', { location: 'eastus' });
  await put(service, version, { location: 'eastus', sku: { name: 'Developer', capacity: 1 }, properties: { publisherEmail: 'a@example.com', publisherName: 'a' } });
  await put(`${service}/apis/x`, version, { properties: { displayName: 'x', path: 'x', serviceUrl: 'http://127.0.0.1:1/', protocols: ['http'], subscriptionRequired: false } });
  await put(`${service}/apis/x/operations/all`, version, { properties: { displayName: 'x', method: 'GET', urlTemplate: '/*' } });
  const setting = `${service}/providers/Microsoft.Insights/diagnosticSettings/s`, workspaceId = `${group}/providers/Microsoft.OperationalInsights/workspaces/w`;
  const answers = [];
  for (const [index, properties] of [{ workspaceId, logs: [null] }, { workspaceId, logs: {} }, { workspaceId: { toString: 1 }, logs: [] }].entries()) {
    answers.push((await arm('PUT', `${setting}${index}`, '2021-05-01-preview', { properties })).status, (await arm('GET', `${setting}${index}`, '2021-05-01-preview')).status);
  }
  await send(ports.apiManagement, '/x/y', { headers: { host: 'contained.azure-api.net' } });
  await pause(500);
  assert.ok(alive(), stderr());
  assert.deepEqual(answers, [400, 404, 400, 404, 400, 404]);
  await put(setting, '2021-05-01-preview', { properties: { workspaceId, logs: [{ category: 'GatewayLogs', enabled: true }] } });
});

test('an IoT Hub Will message that cannot be routed does not end the process', { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-handler-failure-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { certFile, keyFile } = await generateLocalCertificate({ directory });
  const { ports, alive, stderr } = await start(t, { ...withGrader, GLOBALSTACK_IOTHUB_MQTT_PORT: '0', GLOBALSTACK_IOTHUB_TLS_CERT_FILE: certFile, GLOBALSTACK_IOTHUB_TLS_KEY_FILE: keyFile }), arm = armCaller(ports);
  const host = 'contained.azure-devices.net';
  const policy = { keyName: 'iothubowner', primaryKey: Buffer.alloc(32, 1).toString('base64'), secondaryKey: Buffer.alloc(32, 2).toString('base64'), rights: 'RegistryRead, RegistryWrite, ServiceConnect, DeviceConnect' };
  assert.equal((await arm('PUT', group, '2022-09-01', { location: 'eastus' })).status, 201);
  const account = await arm('PUT', `${group}/providers/Microsoft.Storage/storageAccounts/contained`, '2023-05-01', { location: 'eastus', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties: {} });
  assert.ok(account.status < 300, account.text);
  const hub = await arm('PUT', `${group}/providers/Microsoft.Devices/IotHubs/contained`, '2021-07-02', { location: 'eastus', sku: { name: 'S1', capacity: 1 }, properties: { authorizationPolicies: [policy], routing: {
    endpoints: { storageContainers: [{ name: 'st', connectionString: 'DefaultEndpointsProtocol=https;AccountName=contained;AccountKey=eA==;EndpointSuffix=core.windows.net', containerName: 'c', encoding: 'JSON' }] },
    routes: [{ name: 'r', source: 'DeviceMessages', condition: 'true', endpointNames: ['st'], isEnabled: true }] } } });
  assert.ok(hub.status < 300, hub.text);
  const created = await send(ports.iotHub, '/devices/d1?api-version=2021-04-12', { method: 'PUT', body: '{"deviceId":"d1"}',
    headers: { host, authorization: createSasToken({ resourceUri: host, key: policy.primaryKey, keyName: 'iothubowner' }), 'content-type': 'application/json' } });
  assert.equal(created.status, 200, created.text);
  const { primaryKey } = JSON.parse(created.text).authentication.symmetricKey;
  const text = value => { const bytes = Buffer.from(value), length = Buffer.alloc(2); length.writeUInt16BE(bytes.length); return Buffer.concat([length, bytes]); };
  // CONNECT with a user name, a password and a Will: JSON nested deeper than the storage record can be written.
  const body = Buffer.concat([text('MQTT'), Buffer.from([4, 0xc6, 0, 60]), text('d1'), text('devices/d1/messages/events/$.ct=application%2Fjson&$.ce=utf-8'),
    text('['.repeat(10000) + ']'.repeat(10000)), text(`${host}/d1/?api-version=2021-04-12`), text(createSasToken({ resourceUri: `${host}/devices/d1`, key: primaryKey }))]);
  const connect = Buffer.concat([Buffer.from([0x10, 0x80 | body.length % 128, 0x80 | (body.length >> 7) % 128, body.length >> 14]), body]);
  const ack = await overTls(t, certFile, { port: ports.iotHubMqtt, servername: host, bytes: connect.toString('base64') });
  assert.equal(Buffer.from(ack.bytes, 'base64')[3], 0);
  for (let tries = 0; !/Will message was not processed/.test(stderr()) && alive() && tries < 200; tries += 1) await pause(20);
  // The shape limit may refuse this Will before it reaches the route, in which case nothing is logged.
  assert.ok(alive(), stderr());
  assert.equal((await send(ports.iotHub, '/devices/d1?api-version=2021-04-12', { headers: { host, authorization: createSasToken({ resourceUri: host, key: policy.primaryKey, keyName: 'iothubowner' }) } })).status, 200);
});

test('an error in a timer still ends the process with the crash record', { timeout: 120000 }, async t => {
  const { fail, exited, stderr } = await start(t);
  await fail('timer');
  assert.equal((await exited)[0], crashExitCode);
  assert.match(stderr(), /^\[globalstack\] crash \{"kind":"uncaughtException".*"activity":\{"chainId"/m);
  assert.doesNotMatch(stderr(), /handler failed/);
});

test('without a grader a failing handler ends its request and not the process', { timeout: 120000 }, async t => {
  const { fail, failures, exited, stderr, alive } = await start(t, {});
  for (const way of ['thrown', 'rejected']) {
    const answer = await fail(way);
    assert.deepEqual([answer.status, JSON.parse(answer.text), answer.headers['content-encoding']], [500, internalError, undefined], way);
  }
  assert.deepEqual(await fail('started'), { cut: true, status: 206, text: 'part' });
  assert.equal((await fail('finished')).text, 'done');
  for (let tries = 0; failures().length < 4 && tries < 200; tries += 1) await pause(20);
  assert.deepEqual(failures().map(({ listener }) => listener), Array(4).fill('appConfiguration'));
  assert.ok(alive(), stderr());
  await fail('timer');
  assert.equal((await exited)[0], crashExitCode);
  assert.match(stderr(), /^\[globalstack\] crash \{"kind":"uncaughtException".*"activity":null/m);
});

for (const [mode, extra] of [['with', withGrader], ['without', {}]]) {
  test(`a stored account with a field of the wrong type does not end the emulator, ${mode} the grader`, { timeout: 120000 }, async t => {
    const { ports, grader, failures, alive, stderr } = await start(t, { ...extra, ...(mode === 'with' && { GLOBALSTACK_ALLOW_AGENT_ADMIN: '1' }) });
    const arm = armCaller(ports), path = `${group}/providers/Microsoft.Storage/storageAccounts/brokenrules`;
    assert.equal((await arm('PUT', group, '2022-09-01', { location: 'eastus' })).status, 201);
    assert.ok((await arm('PUT', path, '2023-05-01', { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} })).status < 300);
    const state = JSON.parse((await arm('GET', '/_globalstack/state', '1')).text);
    const { value } = state.resources.find(({ key }) => key === path.toLowerCase());
    Object.assign(value, { tags: 7 });
    value.properties.networkAcls = { defaultAction: 'Deny', ipRules: 5 };
    const loaded = await arm('PUT', '/_globalstack/state', '1', state);
    assert.ok(loaded.status < 300, loaded.text);
    const ask = (service, target, port = ports[service], domain = 'core.windows.net') => send(port, target, { headers: { host: `brokenrules.${service}.${domain}` } });
    const message = 'The server encountered an internal error. Please retry the request.';
    for (const answer of [await ask('blob', '/c?restype=container'), await ask('queue', '/q'), await ask('table', '/t?comp=acl'), await ask('blob', '/', ports.arm, 'localhost')]) {
      assert.equal(answer.status, 500, answer.text);
      assert.equal(answer.headers['x-ms-error-code'], 'InternalError');
      assert.ok(answer.text.includes(`<Error><Code>InternalError</Code><Message>${message}\nRequestId:${answer.headers['x-ms-request-id']}\n`), answer.text);
    }
    const table = await ask('table', '/Tables');
    assert.equal(table.status, 500);
    const error = JSON.parse(table.text)['odata.error'];
    assert.equal(error.code, 'InternalError');
    assert.ok(error.message.value.startsWith(message));
    // A listener without an answer of its own gets the general one.
    const general = await send(ports.appConfiguration, '/', { headers: { 'x-fail': 'rejected' } });
    assert.deepEqual([general.status, JSON.parse(general.text)], [500, internalError]);
    assert.ok(alive(), stderr());
    assert.equal(failures().length, 6);
    if (mode === 'with') assert.equal((await grader('GET', 'summary')).activity.handlerFailed, 6);
  });
}
