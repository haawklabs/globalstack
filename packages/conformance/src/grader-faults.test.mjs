import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { answered } from './support/activity.mjs';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { createFaultPlan, parseFaultPlan } from '../../../apps/emulator/faults.mjs';
import { verifyActivityPage } from '../../../apps/emulator/grader.mjs';
import { fixedPorts } from './support/fixed-ports.mjs';

const token = 'grader-faults-'.padEnd(40, 'x');
const tenant = '00000000-0000-0000-0000-000000000000';
const sub = `/subscriptions/${tenant}`;
const group = `${sub}/resourceGroups/fault-rg`;
const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));
const randomPorts = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const storageAccount = name => `${group}/providers/Microsoft.Storage/storageAccounts/${name}?api-version=2023-05-01`;
const vault = name => `${group}/providers/Microsoft.KeyVault/vaults/${name}?api-version=2023-07-01`;
const identity = name => `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${name}?api-version=2023-01-31`;
const accountBody = { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} };
const vaultBody = { location: 'westus2', properties: { tenantId: tenant, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } };

async function start(t, { grader: withGrader = true, env = {} } = {}) {
  const child = fork(server, [], { silent: true, env: await fixedPorts({ PATH: process.env.PATH, HOME: process.env.HOME, ...randomPorts, ...env,
    ...(withGrader ? { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token } : {}) }) });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  child.stdout.resume();
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  const ready = await Promise.race([once(child, 'message').then(([message]) => message), exited.then(([code]) => ({ type: 'exit', code }))]);
  assert.equal(ready.type, 'ready', stderr);
  const { ports, tls } = ready;
  // node:http keeps a Host header as given, which fetch does not allow, and data planes route by it.
  const request = (port, method, path, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const sent = http.request({ host: '127.0.0.1', port, method, path, headers: { ...headers, ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }) }, agent: false }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: response.statusCode, text, json, headers: response.headers });
      });
    });
    sent.on('error', reject);
    sent.end(body);
  });
  const local = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
  const arm = (method, path, body) => request(ports.arm, method, path, { headers: local, ...(body ? { body: JSON.stringify(body) } : {}) });
  const grader = (method, path, body) => request(ports.grader, method, path, { headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const plan = async body => {
    const response = await grader('PUT', '/grader/v1/faults', body);
    assert.equal(response.status, 200, response.text);
    return response.json;
  };
  const signed = (service, account, { host = `${account}.${service}.core.windows.net`, send = (...args) => request(ports[service], ...args), key: known } = {}) => async (method, path, body, headers = {}) => {
    const key = known ?? (await arm('POST', `${group}/providers/Microsoft.Storage/storageAccounts/${account}/listKeys?api-version=2023-05-01`)).json?.keys?.[0]?.value ?? '';
    const url = new URL(path, 'http://storage'), date = new Date().toUTCString();
    const resource = service === 'table' ? `/${account}${url.pathname}`
      : [`/${account}${url.pathname}`, ...[...url.searchParams].map(([name, value]) => `${name.toLowerCase()}:${value}`).sort()].join('\n');
    // Queue Storage takes the full SharedKey form only; this is it for a request without a body or conditional headers.
    const text = service === 'queue' ? `${method}\n\n\n\n\n\n\n\n\n\n\n\nx-ms-date:${date}\nx-ms-version:2023-11-03\n${resource}` : `${date}\n${resource}`;
    const signature = createHmac('sha256', Buffer.from(key, 'base64')).update(text).digest('base64');
    return send(method, path, { headers: { host, authorization: `${service === 'queue' ? 'SharedKey' : 'SharedKeyLite'} ${account}:${signature}`, 'x-ms-date': date, 'x-ms-version': '2023-11-03', ...headers },
      ...(body === undefined ? {} : { body }) });
  };
  const keyVault = (name, method, path, body) => request(ports.keyVault, method, path, { headers: { ...local, host: `${name}.vault.azure.net` }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const activity = async () => {
    const page = (await grader('GET', '/grader/v1/activity?limit=10000')).json;
    assert.ok(verifyActivityPage(page));
    return answered(page.entries);
  };
  const hits = async () => Object.fromEntries((await grader('GET', '/grader/v1/faults')).json.rules.map(rule => [rule.id, [rule.matches, rule.hits]]));
  return { ports, tls, request, arm, grader, plan, signed, keyVault, activity, hits };
}

// Sends over the HTTPS listener, or through the proxy for Azure hostnames, from a process that trusts the emulator's certificate.
function httpsClient(t, { ports, tls }) {
  const child = fork(fileURLToPath(new URL('./support/https-client.mjs', import.meta.url)), [], { env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_EXTRA_CA_CERTS: tls.certificateFile } });
  t.after(() => { child.kill('SIGKILL'); });
  const send = route => async (method, path, { headers }) => {
    child.send({ ...route, method, path, headers });
    const [answer] = await once(child, 'message');
    assert.equal(answer.error, undefined);
    return answer;
  };
  return { secure: send({ port: tls.port }), proxied: send({ proxy: ports.arm }) };
}

async function settled(arm, path) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const read = await arm('GET', path);
    if (read.json?.properties?.provisioningState === 'Succeeded') return read;
    await pause(25);
  }
  assert.fail(`${path} did not reach Succeeded`);
}
// Dates, lengths and the retry hint differ by response; every other header name must be one the listener sends on its own errors.
const headerNames = response => Object.keys(response.headers).filter(name => !['retry-after'].includes(name)).sort();
const operationPath = response => { const url = new URL(response.headers['azure-asyncoperation']); return `${url.pathname}${url.search}`; };
const faultsOf = (entries, method, fragment) => entries.filter(entry => entry.method === method && entry.path.includes(fragment)).map(entry => entry.faults ?? null);

test('a fault plan is checked when it is set, and says which combinations are not supported', async t => {
  const emulator = await start(t);
  const refused = async (body, code, pattern) => {
    const response = await emulator.grader('PUT', '/grader/v1/faults', body);
    assert.deepEqual([response.status, response.json?.error?.code], [400, code], response.text);
    assert.match(response.json.error.message, pattern);
  };
  await refused({ rules: [{ effect: { type: 'explode' } }] }, 'InvalidFaultPlan', /effect\.type must be one of/);
  await refused({ rules: [{ effect: { type: 'delay', ms: 10 }, surprise: 1 }] }, 'InvalidFaultPlan', /unknown field 'surprise'/);
  await refused({ rules: [{ effect: { type: 'delay', ms: 10 }, probability: 0 }] }, 'InvalidFaultPlan', /probability/);
  await refused({ rules: [{ match: { listener: 'nowhere' }, effect: { type: 'delay', ms: 10 } }] }, 'InvalidFaultPlan', /unknown value 'nowhere'/);
  await refused({ rules: [{ id: 'a', effect: { type: 'delay', ms: 1 } }, { id: 'a', effect: { type: 'delay', ms: 1 } }] }, 'InvalidFaultPlan', /more than once/);
  await refused({ rules: [{ effect: { type: 'throttle' } }] }, 'UnsupportedFault', /needs match\.listener/);
  await refused({ rules: [{ match: { listener: ['arm', 'search'] }, effect: { type: 'throttle' } }] }, 'UnsupportedFault', /not supported on listener 'search'/);
  await refused({ rules: [{ match: { listener: 'eventGrid' }, effect: { type: 'error', status: 500, code: 'X', message: 'x' } }] }, 'UnsupportedFault', /not supported on listener 'eventGrid'/);
  await refused({ rules: [{ match: { listener: 'blob' }, effect: { type: 'throttle', retryAfterSeconds: 3 } }] }, 'UnsupportedFault', /no Retry-After header/);
  await refused({ rules: [{ match: { listener: 'arm' }, effect: { type: 'error', status: 409 } }] }, 'UnsupportedFault', /no default Azure error for status 409 on listener 'arm'/);
  await refused({ rules: [{ match: { listener: 'keyVault' }, effect: { type: 'error', status: 500 } }] }, 'UnsupportedFault', /listener 'keyVault'/);
  await refused({ rules: [{ match: { listener: 'blob' }, effect: { type: 'slowProvisioning', durationMs: 100 } }] }, 'UnsupportedFault', /listener 'arm' only/);
  await refused({ rules: [{ match: { method: 'DELETE' }, effect: { type: 'failProvisioning', code: 'X', message: 'x' } }] }, 'UnsupportedFault', /PUT of a resource only/);
  await refused({ rules: [{ match: { operation: 'delete' }, effect: { type: 'slowProvisioning', durationMs: 100 } }] }, 'UnsupportedFault', /not to operation 'delete'/);
  await refused({ rules: [{ match: { listener: 'blob', resourceType: 'Microsoft.Storage/storageAccounts' }, effect: { type: 'delay', ms: 1 } }] }, 'UnsupportedFault', /management API only/);
  const malformed = await emulator.request(emulator.ports.grader, 'PUT', '/grader/v1/faults', { headers: { authorization: `Bearer ${token}` }, body: '{' });
  assert.deepEqual([malformed.status, malformed.json.error.code], [400, 'InvalidFaultPlan']);
  // A refused plan leaves no plan behind.
  assert.deepEqual((await emulator.grader('GET', '/grader/v1/faults')).json, { seed: null, setAt: null, rules: [] });
  assert.equal((await emulator.grader('GET', '/grader/v1/summary')).json.faults, null);

  const set = await emulator.plan({ seed: 7, rules: [{ match: { listener: 'arm', method: 'get' }, effect: { type: 'delay', ms: 1 }, times: 2 }] });
  assert.deepEqual(set.rules, [{ id: 'rule-1', match: { listener: ['arm'], method: ['GET'] }, effect: { type: 'delay', ms: 1 }, times: 2, matches: 0, hits: 0 }]);
  assert.equal(set.seed, 7);
  assert.deepEqual((await emulator.grader('GET', '/grader/v1/summary')).json.faults, { rules: 1, hits: 0 });
  assert.equal((await emulator.grader('POST', '/grader/v1/faults')).status, 405);
  assert.equal((await emulator.request(emulator.ports.grader, 'GET', '/grader/v1/faults')).status, 401);
  assert.deepEqual((await emulator.grader('DELETE', '/grader/v1/faults')).json, { cleared: true });
  assert.deepEqual((await emulator.grader('DELETE', '/grader/v1/faults')).json, { cleared: false });
});

test('an agent can neither set nor read the plan, and no agent-facing answer mentions it', async t => {
  const emulator = await start(t);
  const body = { seed: 1, rules: [{ id: 'hidden-rule', match: { listener: 'arm', resourceType: 'Microsoft.Storage/storageAccounts', method: 'PUT' }, effect: { type: 'throttle' } }] };
  // What an agent can read, as the number of suspicious words in it: setting a plan and meeting a fault must not change any count.
  const words = response => (`${JSON.stringify(response.headers)}${response.text}`.replace(/default/gi, '').match(/fault|hidden-rule|inject|chaos|grader/gi) ?? []).length;
  const readable = async () => {
    const counts = {};
    for (const path of ['/_globalstack/health', '/_globalstack/capabilities', '/_globalstack/coverage', '/_globalstack/policy/events', '/metadata/endpoints?api-version=2022-09-01',
      `${sub}/providers?api-version=2021-04-01`, `${sub}/providers/Microsoft.Insights/eventtypes/management/values?api-version=2015-04-01&$filter=${encodeURIComponent("eventTimestamp ge '2020-01-01T00:00:00Z'")}`,
      `${sub}/resources?api-version=2021-04-01`, '/_globalstack/state', '/grader/v1/faults', '/']) counts[path] = words(await emulator.arm('GET', path));
    counts.portal = words(await emulator.request(emulator.ports.portal, 'GET', '/'));
    counts['portal state'] = words(await emulator.request(emulator.ports.portal, 'GET', '/api/state'));
    return counts;
  };
  await emulator.arm('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' });
  const before = await readable();
  await emulator.plan(body);
  const agentPorts = Object.entries(emulator.ports).filter(([name]) => name !== 'grader');
  assert.ok(agentPorts.length > 15);
  for (const [name, port] of agentPorts) {
    for (const [method, authorization] of [['GET', `Bearer ${token}`], ['PUT', `Bearer ${token}`], ['DELETE', `Bearer ${token}`], ['GET', 'Bearer globalstack-local-token']]) {
      const response = await emulator.request(port, method, '/grader/v1/faults', { headers: { authorization, 'content-type': 'application/json' }, ...(method === 'PUT' ? { body: JSON.stringify({ rules: [] }) } : {}) });
      assert.equal(response.status, 404, `${method} on ${name}`);
      assert.equal(words(response), 0);
    }
  }
  assert.equal((await emulator.grader('GET', '/grader/v1/faults')).json.rules.length, 1, 'the plan is still the one the grader set');

  const throttled = await emulator.arm('PUT', storageAccount('hiddenstore01'), accountBody);
  assert.equal(throttled.status, 429);
  assert.equal(words(throttled), 0);
  assert.deepEqual(await readable(), before);
});

test('with the grader off there is no fault route and nothing to set', async t => {
  const emulator = await start(t, { grader: false });
  assert.equal(emulator.ports.grader, undefined);
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const response = await emulator.arm(method, '/grader/v1/faults', method === 'PUT' ? { rules: [{ effect: { type: 'delay', ms: 500 } }] } : undefined);
    assert.ok(response.status >= 400 && response.status !== 429, `${method} answered ${response.status}`);
  }
  await emulator.arm('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' });
  assert.equal((await emulator.arm('PUT', identity('plain-id'), { location: 'westus2' })).status, 201);
});

test('throttle, error and delay on the management API look like Azure and are marked only in the grader log', { timeout: 60000 }, async t => {
  const emulator = await start(t);
  const { arm } = emulator;
  await arm('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' });
  const genuine = await arm('GET', vault('no-such-vault'));
  assert.equal(genuine.status, 404);

  await emulator.plan({ seed: 'management', rules: [
    { id: 'throttle-accounts', match: { listener: 'arm', method: 'PUT', resourceType: 'Microsoft.Storage/storageAccounts' }, effect: { type: 'throttle', retryAfterSeconds: 7 }, times: 1 },
    { id: 'throttle-vault-reads', match: { listener: 'arm', resourceType: 'microsoft.keyvault/vaults', operation: 'read', resourceName: 'busy-*' }, effect: { type: 'throttle' }, times: 2 },
    { id: 'unavailable-identities', match: { listener: 'arm', resourceType: 'Microsoft.ManagedIdentity/userAssignedIdentities', operation: 'create' }, effect: { type: 'error', status: 503 }, afterMatches: 1, times: 1 },
    { id: 'conflict-vault-delete', match: { listener: 'arm', resourceType: 'Microsoft.KeyVault/vaults', operation: 'delete' },
      effect: { type: 'error', status: 409, code: 'AnotherOperationInProgress', message: 'Another operation on this or dependent resource is in progress.' }, times: 1 },
    { id: 'internal-group-list', match: { listener: 'arm', path: '/subscriptions/*/resourcegroups', method: 'GET' }, effect: { type: 'error', status: 500 }, times: 1 },
    { id: 'slow-identity-list', match: { listener: 'arm', resourceType: 'Microsoft.ManagedIdentity/userAssignedIdentities', operation: 'list' }, effect: { type: 'delay', ms: 300 }, times: 1 },
    { id: 'slow-account-read', match: { listener: 'arm', resourceType: 'Microsoft.Storage/storageAccounts', operation: 'read' }, effect: { type: 'delay', minMs: 150, maxMs: 250 }, times: 1 },
  ] });

  const anonymous = await emulator.request(emulator.ports.arm, 'PUT', storageAccount('faultstore01'), { headers: { 'content-type': 'application/json' }, body: JSON.stringify(accountBody) });
  assert.deepEqual([anonymous.status, anonymous.json.error.code], [401, 'InvalidAuthenticationToken'], 'without a token the management API answers as it always does');
  const throttled = await arm('PUT', storageAccount('faultstore01'), accountBody);
  assert.equal(throttled.status, 429);
  assert.equal(throttled.headers['retry-after'], '7');
  assert.deepEqual(Object.keys(throttled.json), ['error']);
  assert.deepEqual(Object.keys(throttled.json.error), ['code', 'message']);
  assert.equal(throttled.json.error.code, 'SubscriptionRequestsThrottled');
  assert.equal(throttled.json.error.message, `Number of 'write' requests for subscription '${tenant}' actor '22222222-2222-2222-2222-222222222222' exceeded. `
    + "Please try again after '7' seconds after additional tokens are available. Refer to https://aka.ms/arm-throttling for additional information.");
  assert.deepEqual(headerNames(throttled), headerNames(genuine));
  assert.match(throttled.headers['x-ms-request-id'], /^[0-9a-f-]{36}$/);
  assert.equal((await emulator.grader('GET', '/grader/v1/resources?type=Microsoft.Storage/storageAccounts')).json.count, 0, 'a throttled write changes nothing');
  assert.equal((await arm('PUT', storageAccount('faultstore01'), accountBody)).status, 202, 'the retry succeeds');

  assert.equal((await arm('PUT', vault('busy-vault'), vaultBody)).status, 200);
  assert.equal((await arm('PUT', vault('calm-vault'), vaultBody)).status, 200);
  assert.equal((await arm('GET', vault('calm-vault'))).status, 200, 'the name glob leaves other vaults alone');
  const vaultReads = [await arm('GET', vault('busy-vault')), await arm('GET', vault('busy-vault')), await arm('GET', vault('busy-vault'))];
  assert.deepEqual(vaultReads.map(response => response.status), [429, 429, 200]);
  assert.equal(vaultReads[0].headers['retry-after'], '5');
  assert.match(vaultReads[0].json.error.message, /^Number of 'read' requests/);

  const identities = [];
  for (const name of ['id-one', 'id-two', 'id-three']) identities.push(await arm('PUT', identity(name), { location: 'westus2' }));
  assert.deepEqual(identities.map(response => response.status), [201, 503, 201]);
  assert.deepEqual(identities[1].json, { error: { code: 'ServiceUnavailable', message: 'The service is temporarily unavailable. Please retry the request later.' } });
  assert.deepEqual(headerNames(identities[1]), headerNames(genuine));
  assert.equal((await arm('PUT', identity('id-one'), { location: 'westus2' })).status, 200, 'an update is not a create');

  const conflict = await arm('DELETE', vault('calm-vault'));
  assert.deepEqual([conflict.status, conflict.json], [409, { error: { code: 'AnotherOperationInProgress', message: 'Another operation on this or dependent resource is in progress.' } }]);
  assert.equal((await arm('GET', vault('calm-vault'))).status, 200, 'the refused delete removed nothing');
  assert.equal((await arm('DELETE', vault('calm-vault'))).status, 200);

  const internal = await arm('GET', `${sub}/resourcegroups?api-version=2021-04-01`);
  assert.equal(internal.status, 500);
  assert.equal(internal.json.error.code, 'InternalServerError');
  assert.match(internal.json.error.message, /^Encountered an internal server error\. The tracking activity id is '[0-9a-f-]{36}', correlation id is '[0-9a-f-]{36}'\.$/);
  assert.equal((await arm('GET', `${sub}/resourcegroups?api-version=2021-04-01`)).status, 200);

  let started = Date.now();
  const listed = await arm('GET', `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities?api-version=2023-01-31`);
  assert.ok(Date.now() - started >= 295, 'the list waited');
  assert.deepEqual([listed.status, listed.json.value.length], [200, 2]);
  started = Date.now();
  assert.equal((await arm('GET', storageAccount('faultstore01'))).status, 200);
  const waited = Date.now() - started;
  assert.ok(waited >= 145 && waited < 1500, `waited ${waited} ms`);

  assert.deepEqual(await emulator.hits(), { 'throttle-accounts': [2, 1], 'throttle-vault-reads': [3, 2], 'unavailable-identities': [3, 1], 'conflict-vault-delete': [2, 1],
    'internal-group-list': [2, 1], 'slow-identity-list': [1, 1], 'slow-account-read': [1, 1] });
  assert.deepEqual((await emulator.grader('GET', '/grader/v1/summary')).json.faults, { rules: 7, hits: 8 });

  const entries = await emulator.activity();
  assert.deepEqual(faultsOf(entries, 'PUT', 'faultstore01'), [null, [{ rule: 'throttle-accounts', effect: 'throttle' }], null], 'the request without a token carries no fault');
  assert.deepEqual(faultsOf(entries, 'PUT', 'userAssignedIdentities/id-two'), [[{ rule: 'unavailable-identities', effect: 'error' }]]);
  assert.deepEqual(faultsOf(entries, 'DELETE', 'calm-vault'), [[{ rule: 'conflict-vault-delete', effect: 'error' }], null]);
  assert.deepEqual(faultsOf(entries, 'GET', 'userAssignedIdentities?'), [[{ rule: 'slow-identity-list', effect: 'delay' }]]);
  const slow = entries.find(entry => entry.faults?.[0].rule === 'slow-identity-list');
  assert.ok(slow.status === 200 && slow.durationMs >= 295);
  assert.equal(entries.filter(entry => entry.faults).length, 8);
  // An entry without a fault has no field about faults.
  assert.deepEqual(Object.keys(entries.find(entry => !entry.faults)), ['seq', 'time', 'listener', 'method', 'path', 'principal', 'completed', 'status', 'durationMs', 'operation', 'resourceId', 'written', 'removed', 'completedSeq', 'completedAt']);
});

test('slow and failed provisioning are seen through polling as a client sees them', { timeout: 60000 }, async t => {
  const emulator = await start(t);
  const { arm } = emulator;
  await arm('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' });
  const quota = { code: 'SubscriptionQuotaExceeded', message: 'Subscription has reached the quota of storage accounts in this region.' };
  await emulator.plan({ seed: 3, rules: [
    { id: 'slow-vault', match: { resourceType: 'Microsoft.KeyVault/vaults', resourceName: 'slow-*' }, effect: { type: 'slowProvisioning', durationMs: 1200, provisioningState: 'RegisteringDns' } },
    { id: 'slow-account', match: { resourceType: 'Microsoft.Storage/storageAccounts', resourceName: 'slowstore*', operation: 'create' }, effect: { type: 'slowProvisioning', durationMs: 1200, retryAfterSeconds: 2 } },
    { id: 'quota-account', match: { resourceType: 'Microsoft.Storage/storageAccounts', resourceName: 'quotastore*' }, effect: { type: 'failProvisioning', ...quota }, times: 2 },
    { id: 'late-vault-failure', match: { resourceType: 'Microsoft.KeyVault/vaults', resourceName: 'doomed-*' }, effect: { type: 'failProvisioning', durationMs: 600, code: 'InternalServerError', message: 'An unexpected error occurred.' } },
  ] });

  // A held vault keeps the recorded create status and body while the fault controls polling.
  const slowVault = await arm('PUT', vault('slow-vault'), vaultBody);
  assert.equal(slowVault.status, 200);
  assert.equal(slowVault.json.properties.provisioningState, 'RegisteringDns');
  assert.equal(slowVault.headers['retry-after'], '1');
  assert.ok(slowVault.headers.location);
  const vaultOperation = operationPath(slowVault);
  const firstPoll = await arm('GET', vaultOperation);
  assert.deepEqual([firstPoll.status, firstPoll.json, firstPoll.headers['retry-after']], [200, { status: 'InProgress' }, '1']);
  for (let read = 0; read < 5; read += 1) assert.equal((await arm('GET', vault('slow-vault'))).json.properties.provisioningState, 'RegisteringDns', 'reads do not move a held resource on');
  const listedVaults = await arm('GET', `${group}/providers/Microsoft.KeyVault/vaults?api-version=2023-07-01`);
  assert.deepEqual(listedVaults.json.value.map(item => item.properties.provisioningState), ['RegisteringDns']);
  assert.equal((await emulator.grader('GET', '/grader/v1/resources?type=Microsoft.KeyVault/vaults')).json.value[0].provisioningState, 'RegisteringDns');
  // Another operation finishing must not finish this one.
  const other = await arm('PUT', storageAccount('plainstore01'), accountBody);
  assert.equal((await arm('GET', operationPath(other))).json.status, 'Succeeded');
  assert.equal((await arm('GET', vaultOperation)).json.status, 'InProgress');

  // A type that is long-running anyway keeps its own 202 and stays in its first state for the duration.
  const slowAccount = await arm('PUT', storageAccount('slowstore01'), accountBody);
  assert.deepEqual([slowAccount.status, slowAccount.text, slowAccount.headers['retry-after']], [202, '', '2']);
  assert.deepEqual(headerNames(slowAccount), headerNames(other), 'a held write has the headers of an ordinary accepted write');
  assert.equal((await arm('GET', operationPath(slowAccount))).json.status, 'InProgress');
  for (let read = 0; read < 5; read += 1) assert.equal((await arm('GET', storageAccount('slowstore01'))).json.properties.provisioningState, 'Creating');
  const child = await arm('PUT', `${group}/providers/Microsoft.Storage/storageAccounts/slowstore01/blobServices/default/containers/data?api-version=2023-05-01`, {});
  assert.deepEqual([child.status, child.json.error.code], [409, 'StorageAccountIsNotProvisioned']);

  let polls = 0, status;
  for (; polls < 100 && status !== 'Succeeded'; polls += 1) { await pause(100); ({ status } = (await arm('GET', vaultOperation)).json); }
  assert.ok(status === 'Succeeded' && polls >= 5, `succeeded after ${polls} polls`);
  assert.equal((await arm('GET', vault('slow-vault'))).json.properties.provisioningState, 'Succeeded');
  await pause(300);
  // The list is read before any read of the account by ID: the clock alone ends the hold.
  const listedAccounts = await arm('GET', `${group}/providers/Microsoft.Storage/storageAccounts?api-version=2023-05-01`);
  assert.equal(listedAccounts.json.value.find(item => item.name === 'slowstore01').properties.provisioningState, 'Succeeded');
  assert.deepEqual((await arm('GET', operationPath(slowAccount))).json, { status: 'Succeeded', properties: { provisioningState: 'Succeeded' } });
  assert.equal((await arm('PUT', vault('slow-vault'), vaultBody)).json.properties.provisioningState, 'RegisteringDns', 'an update of a matching resource is held too');
  assert.equal((await arm('PUT', storageAccount('slowstore01'), accountBody)).status, 200, 'the account rule names create only');

  const failed = await arm('PUT', storageAccount('quotastore01'), accountBody);
  assert.equal(failed.status, 202, 'the write is accepted');
  const outcome = await arm('GET', operationPath(failed));
  assert.deepEqual([outcome.status, outcome.json], [200, { status: 'Failed', properties: { provisioningState: 'Failed' }, error: quota }]);
  assert.equal((await arm('GET', storageAccount('quotastore01'))).json.properties.provisioningState, 'Failed');
  assert.equal((await emulator.grader('GET', '/grader/v1/resources?type=Microsoft.Storage/storageAccounts')).json.value.find(item => item.name === 'quotastore01').provisioningState, 'Failed');

  const doomed = await arm('PUT', vault('doomed-vault'), vaultBody);
  assert.deepEqual([doomed.status, doomed.json.properties.provisioningState], [200, 'Creating']);
  assert.equal((await arm('GET', operationPath(doomed))).json.status, 'InProgress');
  await pause(700);
  assert.equal((await arm('GET', vault('doomed-vault'))).json.properties.provisioningState, 'Failed', 'the resource read alone shows the failure');
  assert.deepEqual((await arm('GET', operationPath(doomed))).json.error, { code: 'InternalServerError', message: 'An unexpected error occurred.' });

  // In a template deployment the resource fails and the deployment reports it the way it reports any failed resource.
  const deployment = await arm('PUT', `${group}/providers/Microsoft.Resources/deployments/part-way?api-version=2021-04-01`, { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [
      { type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: 'deployed-first', location: 'westus2' },
      { type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01', name: 'quotastore02', dependsOn: ['deployed-first'], ...accountBody },
      { type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: 'deployed-last', location: 'westus2', dependsOn: ['quotastore02'] },
    ] } } });
  assert.equal(deployment.status, 201, deployment.text);
  const poll = await arm('GET', operationPath(deployment));
  assert.equal(poll.json.status, 'Failed');
  assert.equal(poll.json.error.code, 'DeploymentFailed');
  assert.deepEqual(poll.json.error.details, [quota]);
  assert.equal((await arm('GET', identity('deployed-first'))).status, 200, 'what was deployed before the failure stays');
  assert.equal((await arm('GET', identity('deployed-last'))).status, 404, 'what came after it was not started');
  const operations = await arm('GET', `${group}/providers/Microsoft.Resources/deployments/part-way/operations?api-version=2021-04-01`);
  assert.deepEqual(operations.json.value.map(item => [item.properties.targetResource.resourceName, item.properties.provisioningState]), [['deployed-first', 'Succeeded'], ['quotastore02', 'Failed']]);
  assert.equal((await arm('PUT', storageAccount('quotastore03'), accountBody)).status, 202);
  assert.equal((await settled(arm, storageAccount('quotastore03'))).status, 200, 'the rule fired twice and is spent');

  assert.deepEqual(await emulator.hits(), { 'slow-vault': [2, 2], 'slow-account': [1, 1], 'quota-account': [3, 2], 'late-vault-failure': [1, 1] });
  const entries = await emulator.activity();
  assert.deepEqual(faultsOf(entries, 'PUT', 'vaults/slow-vault'), [[{ rule: 'slow-vault', effect: 'slowProvisioning' }], [{ rule: 'slow-vault', effect: 'slowProvisioning' }]]);
  assert.deepEqual(faultsOf(entries, 'PUT', 'quotastore01'), [[{ rule: 'quota-account', effect: 'failProvisioning' }]]);
  assert.deepEqual(faultsOf(entries, 'PUT', 'deployments/part-way'), [[{ rule: 'quota-account', effect: 'failProvisioning' }]]);
  assert.deepEqual(faultsOf(entries, 'GET', 'operationStatuses').filter(Boolean), [], 'a poll is not itself a fault');
});

test('writing a resource again after a failed provisioning clears the failure everywhere', { timeout: 60000 }, async t => {
  const emulator = await start(t);
  const { arm } = emulator;
  await arm('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' });
  const failure = { code: 'InternalServerError', message: 'An unexpected error occurred.' };
  const namespace = `${group}/providers/Microsoft.ServiceBus/namespaces/recover-bus?api-version=2022-10-01-preview`;
  const cases = [
    ['Microsoft.Storage/storageAccounts', storageAccount('recoverstore01'), accountBody],
    ['Microsoft.KeyVault/vaults', vault('recover-vault'), vaultBody],
    ['Microsoft.ManagedIdentity/userAssignedIdentities', identity('recover-identity'), { location: 'westus2' }],
    ['Microsoft.ServiceBus/namespaces', namespace, { location: 'westus2', sku: { name: 'Standard', tier: 'Standard' } }],
  ];
  await emulator.plan({ rules: cases.map(([resourceType]) => ({ match: { listener: 'arm', method: 'PUT', resourceType }, effect: { type: 'failProvisioning', ...failure }, times: 1 })) });
  const graded = async type => (await emulator.grader('GET', `/grader/v1/resources?type=${type}`)).json.value[0];
  for (const [type, path, body] of cases) {
    await arm('PUT', path, body);
    const failed = await arm('GET', path);
    assert.equal(failed.json.properties.provisioningState, 'Failed', type);
    assert.equal((await graded(type)).provisioningState, 'Failed', type);

    const again = await arm('PUT', path, body);
    assert.ok([200, 201, 202].includes(again.status), `${type} ${again.text}`);
    if (again.json) assert.equal(again.json.properties.error, undefined, type);
    const read = await settled(arm, path);
    assert.equal(read.json.properties.error, undefined, type);
    for (let attempt = 0; attempt < 3; attempt += 1) assert.equal((await arm('GET', path)).json.properties.provisioningState, 'Succeeded', type);
    const record = await graded(type);
    assert.equal(record.provisioningState, 'Succeeded', type);
    assert.ok(!JSON.stringify(record).includes(failure.message), type);
    const listed = await arm('GET', path.replace(/\/[^/?]+\?/, '?'));
    assert.deepEqual(listed.json.value.map(item => [item.properties.provisioningState, item.properties.error]), [['Succeeded', undefined]], type);
  }
  // A second write while the injected failure is still pending does not cancel it: resource and operation agree.
  await emulator.plan({ rules: [{ match: { listener: 'arm', method: 'PUT', resourceType: 'Microsoft.KeyVault/vaults', resourceName: 'pending-*' },
    effect: { type: 'failProvisioning', durationMs: 500, ...failure }, times: 1 }] });
  const pending = await arm('PUT', vault('pending-vault'), vaultBody);
  await arm('PUT', vault('pending-vault'), vaultBody);
  await pause(700);
  assert.equal((await arm('GET', operationPath(pending))).json.status, 'Failed');
  assert.equal((await arm('GET', vault('pending-vault'))).json.properties.provisioningState, 'Failed');
  assert.equal((await arm('PUT', vault('pending-vault'), vaultBody)).json.properties.error, undefined);
  assert.equal((await arm('GET', vault('pending-vault'))).json.properties.provisioningState, 'Succeeded');
  // A resource in use while it works again: the recovered account takes child resources.
  const child = await arm('PUT', `${group}/providers/Microsoft.Storage/storageAccounts/recoverstore01/blobServices/default/containers/data?api-version=2023-05-01`, {});
  assert.ok([200, 201].includes(child.status), child.text);
});

test('throttle and error on Blob, Queue and Table Storage and Key Vault use the shapes of those services', { timeout: 60000 }, async t => {
  const emulator = await start(t);
  const { arm } = emulator;
  await arm('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' });
  await arm('PUT', storageAccount('faultdata01'), accountBody);
  await settled(arm, storageAccount('faultdata01'));
  await arm('PUT', vault('fault-vault'), vaultBody);
  const blob = emulator.signed('blob', 'faultdata01'), queue = emulator.signed('queue', 'faultdata01'), table = emulator.signed('table', 'faultdata01');
  const secrets = (method, path, body) => emulator.keyVault('fault-vault', method, path, body);
  assert.equal((await blob('PUT', '/data?restype=container')).status, 201);
  assert.equal((await blob('PUT', '/other?restype=container')).status, 201);
  assert.equal((await blob('PUT', '/data/note.txt', 'hello', { 'x-ms-blob-type': 'BlockBlob' })).status, 201);
  assert.equal((await secrets('PUT', '/secrets/api-key?api-version=7.4', { value: 'not-a-real-secret' })).status, 200);
  const genuine = { blob: await blob('GET', '/data/missing.txt'), queue: await queue('GET', '/missing/messages'), secret: await secrets('GET', '/secrets/missing?api-version=7.4'),
    table: await emulator.request(emulator.ports.table, 'GET', '/Tables', { headers: { host: 'faultdata01.table.core.windows.net', authorization: 'SharedKeyLite faultdata01:AAAA', accept: 'application/json;odata=nometadata' } }) };
  assert.deepEqual([genuine.blob.status, genuine.queue.status, genuine.secret.status, genuine.table.status], [404, 404, 404, 403]);
  assert.ok(genuine.table.json['odata.error']);

  const unauthenticated = {};
  for (const [name, port, method, path, accept] of [['blob', emulator.ports.blob, 'GET', '/data/note.txt'], ['queue', emulator.ports.queue, 'PUT', '/jobs'],
    ['table', emulator.ports.table, 'GET', '/Tables', 'application/json;odata=nometadata'], ['keyVault', emulator.ports.keyVault, 'GET', '/secrets/api-key?api-version=7.4']]) {
    const response = await emulator.request(port, method, path, { headers: { host: name === 'keyVault' ? 'fault-vault.vault.azure.net' : `faultdata01.${name}.core.windows.net`, ...(accept ? { accept } : {}) } });
    unauthenticated[name] = [response.status, response.text.replace(/RequestId:\S+|Time:\S+/g, '')];
  }
  await emulator.plan({ seed: 11, rules: [
    { id: 'blob-busy', match: { listener: 'blob', path: '/data/*', method: ['GET', 'HEAD'] }, effect: { type: 'throttle' }, times: 2 },
    { id: 'blob-internal', match: { listener: 'blob', method: 'PUT', path: '/data/*' }, effect: { type: 'error', status: 500 }, times: 1 },
    { id: 'queue-timeout', match: { listener: 'queue' }, effect: { type: 'error', status: 500, code: 'OperationTimedOut', message: 'Operation could not be completed within the specified time.' }, times: 1 },
    { id: 'table-busy', match: { listener: 'table' }, effect: { type: 'throttle' }, times: 1 },
    { id: 'vault-throttled', match: { listener: 'keyVault', path: '/secrets/*', method: 'GET' }, effect: { type: 'throttle', retryAfterSeconds: 3 }, times: 1 },
    { id: 'vault-unavailable', match: { listener: 'keyVault', method: 'PUT' }, effect: { type: 'error', status: 503, code: 'ServiceUnavailable', message: 'The service is unavailable.' }, times: 1 },
  ] });

  assert.equal((await blob('GET', '/other?restype=container')).status, 200, 'the path glob leaves the other container alone');
  // Without credentials a request is answered by the listener itself, as before the plan, and uses up no fault.
  const anonymous = { blob: () => emulator.request(emulator.ports.blob, 'GET', '/data/note.txt', { headers: { host: 'faultdata01.blob.core.windows.net' } }),
    queue: () => emulator.request(emulator.ports.queue, 'PUT', '/jobs', { headers: { host: 'faultdata01.queue.core.windows.net' } }),
    table: () => emulator.request(emulator.ports.table, 'GET', '/Tables', { headers: { host: 'faultdata01.table.core.windows.net', accept: 'application/json;odata=nometadata' } }),
    keyVault: () => emulator.request(emulator.ports.keyVault, 'GET', '/secrets/api-key?api-version=7.4', { headers: { host: 'fault-vault.vault.azure.net' } }) };
  for (const [name, send] of Object.entries(anonymous)) {
    const response = await send();
    assert.deepEqual([response.status, response.text.replace(/RequestId:\S+|Time:\S+/g, '')], unauthenticated[name], name);
    assert.ok([401, 403].includes(response.status), `${name} answered ${response.status}`);
  }
  assert.deepEqual(Object.values(await emulator.hits()).map(([matches]) => matches), [0, 0, 0, 0, 0, 0]);
  const busy = await blob('GET', '/data/note.txt');
  assert.equal(busy.status, 503);
  assert.equal(busy.headers['x-ms-error-code'], 'ServerBusy');
  assert.equal(busy.headers['retry-after'], undefined);
  assert.match(busy.text, /^<\?xml version="1\.0" encoding="utf-8"\?><Error><Code>ServerBusy<\/Code><Message>Operations per second is over the account limit\.\nRequestId:[0-9a-f-]{36}\nTime:[0-9T:.-]+Z<\/Message><\/Error>$/);
  assert.deepEqual(headerNames(busy), headerNames(genuine.blob));
  const head = await blob('HEAD', '/data/note.txt');
  assert.deepEqual([head.status, head.text, head.headers['x-ms-error-code'], head.headers['content-type']], [503, '', 'ServerBusy', undefined]);
  const read = await blob('GET', '/data/note.txt');
  assert.deepEqual([read.status, read.text], [200, 'hello']);

  const internal = await blob('PUT', '/data/second.txt', 'lost', { 'x-ms-blob-type': 'BlockBlob' });
  assert.deepEqual([internal.status, internal.headers['x-ms-error-code']], [500, 'InternalError']);
  assert.match(internal.text, /<Code>InternalError<\/Code><Message>Server encountered an internal error\. Please try again after some time\.\n/);
  assert.equal((await blob('GET', '/data/second.txt')).status, 404, 'the failed write stored nothing');
  assert.equal((await blob('PUT', '/data/second.txt', 'kept', { 'x-ms-blob-type': 'BlockBlob' })).status, 201);

  const timedOut = await queue('PUT', '/jobs');
  assert.deepEqual([timedOut.status, timedOut.headers['x-ms-error-code']], [500, 'OperationTimedOut']);
  assert.deepEqual(headerNames(timedOut), headerNames(genuine.queue));
  assert.equal((await queue('PUT', '/jobs')).status, 201, 'the failed create left no queue behind');

  const tableBusy = await table('GET', '/Tables', undefined, { accept: 'application/json;odata=nometadata' });
  assert.equal(tableBusy.status, 503);
  assert.deepEqual(Object.keys(tableBusy.json), ['odata.error']);
  assert.equal(tableBusy.json['odata.error'].code, 'ServerBusy');
  assert.match(tableBusy.json['odata.error'].message.value, /^Operations per second is over the account limit\.\nRequestId:/);
  assert.deepEqual(headerNames(tableBusy), headerNames(genuine.table));
  assert.equal((await table('GET', '/Tables', undefined, { accept: 'application/json;odata=nometadata' })).status, 200);

  const throttled = await secrets('GET', '/secrets/api-key?api-version=7.4');
  assert.deepEqual([throttled.status, throttled.headers['retry-after']], [429, '3']);
  assert.deepEqual(throttled.json, { error: { code: 'Throttled', message: 'Request was not processed because too many requests were received. Reason: VaultRequestTypeLimitReached' } });
  assert.deepEqual(headerNames(throttled), headerNames(genuine.secret));
  assert.equal((await secrets('GET', '/secrets/api-key?api-version=7.4')).json.value, 'not-a-real-secret');
  const unavailable = await secrets('PUT', '/secrets/second?api-version=7.4', { value: 'x' });
  assert.deepEqual([unavailable.status, unavailable.json], [503, { error: { code: 'ServiceUnavailable', message: 'The service is unavailable.' } }]);
  assert.equal((await secrets('GET', '/secrets/second?api-version=7.4')).status, 404);

  assert.deepEqual(await emulator.hits(), { 'blob-busy': [4, 2], 'blob-internal': [2, 1], 'queue-timeout': [2, 1], 'table-busy': [2, 1], 'vault-throttled': [3, 1], 'vault-unavailable': [1, 1] });
  const entries = await emulator.activity();
  assert.deepEqual(entries.filter(entry => entry.faults).map(entry => [entry.listener, entry.status, entry.faults[0].rule]),
    [['blob', 503, 'blob-busy'], ['blob', 503, 'blob-busy'], ['blob', 500, 'blob-internal'], ['queue', 500, 'queue-timeout'], ['table', 503, 'table-busy'], ['keyVault', 429, 'vault-throttled'], ['keyVault', 503, 'vault-unavailable']]);
});

// Seeded rules over reads of three resource types; the answers and the grader log are the decisions.
const seededPlan = seed => ({ seed, rules: [
  { id: 'coin-throttle', match: { listener: 'arm', method: 'GET', resourceType: 'Microsoft.ManagedIdentity/userAssignedIdentities' }, effect: { type: 'throttle', retryAfterSeconds: 1 }, probability: 0.5 },
  { id: 'rare-error', match: { listener: 'arm', method: 'GET', resourceType: 'Microsoft.KeyVault/vaults' }, effect: { type: 'error', status: 503 }, probability: 0.3, afterMatches: 2 },
  { id: 'jitter', match: { listener: 'arm', method: 'GET', resourceType: 'Microsoft.Network/virtualNetworks' }, effect: { type: 'delay', minMs: 0, maxMs: 3 }, probability: 0.6, times: 12 },
] });
async function seededRun({ arm, activity, hits }, { noise = false } = {}) {
  const statuses = [];
  for (let index = 0; index < 60; index += 1) {
    const type = ['Microsoft.ManagedIdentity/userAssignedIdentities', 'Microsoft.KeyVault/vaults', 'Microsoft.Network/virtualNetworks'][index % 3];
    statuses.push((await arm('GET', `${group}/providers/${type}?api-version=2023-07-01`)).status);
    // Requests that match no rule must not move any rule's generator.
    if (noise) await arm('GET', `${sub}/resourcegroups?api-version=2021-04-01`);
  }
  const decisions = (await activity()).filter(entry => entry.resourceId && /providers\/Microsoft\.(ManagedIdentity|KeyVault|Network)/.test(entry.path)).map(entry => entry.faults?.[0].rule ?? null);
  return { statuses, decisions, hits: await hits() };
}

test('the same plan and the same sequence of requests give the same faults, in another process and after a reset', { timeout: 120000 }, async t => {
  const first = await start(t), second = await start(t);
  for (const emulator of [first, second]) {
    await emulator.arm('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' });
    await emulator.plan(seededPlan(2026));
  }
  const one = await seededRun(first), two = await seededRun(second, { noise: true });
  assert.equal(one.decisions.length, 60);
  assert.deepEqual(two, one);
  assert.ok(one.statuses.includes(429) && one.statuses.includes(503) && one.statuses.includes(200), 'the plan both fires and passes');
  assert.ok(one.hits['coin-throttle'][1] > 3 && one.hits['coin-throttle'][1] < 17, `${one.hits['coin-throttle'][1]} of 20`);
  assert.ok(one.hits.jitter[0] === 20 && one.hits.jitter[1] <= 12);

  // A reset keeps the plan and starts its counters and generators again from the seed.
  const reset = await first.grader('POST', '/grader/v1/reset');
  assert.deepEqual([reset.status, reset.json.faults], [200, 'restarted']);
  assert.deepEqual(Object.values(await first.hits()), [[0, 0], [0, 0], [0, 0]]);
  await first.arm('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' });
  assert.deepEqual(await seededRun(first), one);

  await second.plan(seededPlan(2027));
  const other = await seededRun(second);
  assert.notDeepEqual(other.statuses, one.statuses, 'another seed gives other decisions');

  // The decision itself, without a server: one generator per rule, advanced only by that rule's matches.
  const decide = () => {
    const plan = createFaultPlan(parseFaultPlan(seededPlan('unit'), ['arm']), { store: () => ({ resources: new Map(), deployments: new Map(), resourceGroups: new Map() }), now: () => 0 });
    return Array.from({ length: 300 }, (_, index) => plan.request({ listener: 'arm', method: 'GET',
      pathname: `${group}/providers/${index % 2 ? 'Microsoft.KeyVault/vaults' : 'Microsoft.ManagedIdentity/userAssignedIdentities'}` })?.rule ?? null);
  };
  assert.deepEqual(decide(), decide());
});

test('a reset restarts the plan or clears it, and a snapshot does not carry one', { timeout: 60000 }, async t => {
  const emulator = await start(t);
  const { arm, grader } = emulator;
  const once = id => ({ seed: 5, rules: [{ id, match: { listener: 'arm', method: 'PUT', resourceType: 'Microsoft.ManagedIdentity/userAssignedIdentities' }, effect: { type: 'throttle' }, times: 1 }] });
  const attempt = async name => { await arm('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' }); return (await arm('PUT', identity(name), { location: 'westus2' })).status; };

  await emulator.plan(once('before-snapshot'));
  assert.deepEqual([await attempt('one'), await attempt('one')], [429, 201]);
  assert.equal((await grader('PUT', '/grader/v1/snapshots/with-one')).status, 201);
  await emulator.plan(once('after-snapshot'));
  assert.deepEqual(await emulator.hits(), { 'after-snapshot': [0, 0] }, 'setting a plan replaces the old one and its counters');
  assert.deepEqual([await attempt('two'), await attempt('two')], [429, 201]);

  const restored = await grader('POST', '/grader/v1/snapshots/with-one/restore');
  assert.deepEqual([restored.status, restored.json.faults], [200, 'restarted']);
  assert.deepEqual(await emulator.hits(), { 'after-snapshot': [0, 0] }, 'the plan in effect is the current one, not the one set when the snapshot was saved');
  assert.equal((await arm('GET', identity('two'))).status, 404);
  assert.deepEqual([await attempt('two'), await attempt('two')], [429, 201], 'the restarted rule fires again');

  const reset = await grader('POST', '/grader/v1/reset');
  assert.equal(reset.json.faults, 'restarted');
  assert.deepEqual([await attempt('three'), await attempt('three')], [429, 201]);
  const entries = await emulator.activity();
  assert.deepEqual(entries.filter(entry => entry.faults).length, 1, 'the new chain holds only what happened after the reset');

  const cleared = await grader('POST', '/grader/v1/reset?faults=clear');
  assert.deepEqual([cleared.status, cleared.json.faults], [200, 'cleared']);
  assert.deepEqual((await grader('GET', '/grader/v1/faults')).json.rules, []);
  assert.equal(await attempt('four'), 201);
  assert.equal((await grader('POST', '/grader/v1/reset')).json.faults, 'none');

  // A delayed request that a reset cuts off is dropped, not answered by the new state.
  await emulator.plan({ rules: [{ match: { listener: 'arm', method: 'PUT', resourceType: 'Microsoft.ManagedIdentity/userAssignedIdentities' }, effect: { type: 'delay', ms: 600 } }] });
  await arm('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' });
  const waiting = arm('PUT', identity('late'), { location: 'westus2' }).then(response => response.status, error => error.code);
  await pause(150);
  assert.equal((await grader('POST', '/grader/v1/reset?faults=clear')).json.interruptedRequests, 1);
  assert.equal(await waiting, 'ECONNRESET');
  await pause(700);
  assert.equal((await grader('GET', '/grader/v1/resources')).json.count, 0);
});

test('listed encoded, dotted, doubled and rearranged spellings of a path meet the rules for the resource when they are carried out', { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-fault-paths-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const emulator = await start(t, { env: { GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: directory, GLOBALSTACK_AZURE_PROXY: 'strict' } });
  const { arm } = emulator;
  await arm('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' });
  const type = 'Microsoft.ManagedIdentity/userAssignedIdentities', version = '?api-version=2023-01-31';
  const id = `${group}/providers/${type}/spelled`, plain = `${id}${version}`;
  assert.equal((await arm('PUT', plain, { location: 'westus2' })).status, 201);
  const rules = (listener, path, more = []) => ({ rules: [{ id: 'path', match: { listener, path }, effect: { type: 'throttle' } }, ...more] });
  // Each spelling is sent without a plan, to see what the handler does with it, and then once under each rule.
  const stored = async () => (await emulator.grader('GET', '/grader/v1/resources')).json.value;
  const check = async ({ listener, label, send, spelled, plans, throttled, served }) => {
    await emulator.grader('DELETE', '/grader/v1/faults');
    const before = await stored(), open = await send(spelled);
    if (!served) {
      assert.ok(open.status >= 400, `${label} is refused: ${open.status} ${open.text}`);
      assert.deepEqual(await stored(), before, label);
    } else assert.ok(open.status < 300, `${label} is carried out: ${open.status} ${open.text}`);
    for (const plan of plans) {
      await emulator.plan(plan);
      const { status } = await send(spelled), rule = plan.rules[0].id;
      assert.equal(status, served ? throttled : open.status, `${label} under the ${rule} rule`);
      assert.deepEqual(await emulator.hits(), { [rule]: served ? [1, 1] : [0, 0] }, label);
      const last = (await emulator.activity()).filter(entry => entry.listener === listener).at(-1);
      assert.deepEqual([last.status, last.faults ?? null], [status, served ? [{ rule, effect: 'throttle' }] : null], label);
    }
  };
  const armPlans = [rules('arm', id), { rules: [{ id: 'type', match: { listener: 'arm', resourceType: type, resourceName: 'spelled', operation: 'update' }, effect: { type: 'throttle' } }] }];
  const put = path => arm('PUT', path, { location: 'westus2' });
  for (const [label, spelled, served = true] of [
    ['as documented', plain],
    ['encoded letter in subscriptions', plain.replace('/s', '/%73')],
    ['encoded letter in the subscription ID', plain.replace('/0000', '/%30000')],
    ['encoded letter in the group', plain.replace('fault', '%66ault')],
    ['encoded letter in providers', plain.replace('/providers', '/%70roviders')],
    ['encoded letter in the type', plain.replace('/user', '/%75ser')],
    ['encoded letter in the name', plain.replace('/spelled', '/%73pelled')],
    ['upper case', `${id.toUpperCase()}${version}`],
    ['dot segments', plain.replace('/providers', '/x/.././providers')],
    ['encoded dot segments', plain.replace('/providers', '/x/%2e%2E/providers')],
    ['doubled slashes', plain.replace('/providers/', '//providers//')],
    ['doubled first slash', `/${plain}`],
    ['host in the path', `//elsewhere${plain}`],
    ['trailing slash', `${id}/${version}`],
    ['backslashes', plain.replace('/providers/', '\\providers\\')],
    ['absolute target', `http://management.azure.com${plain}`],
    ['absolute target with an encoded letter', `http://management.azure.com${plain.replace('/s', '/%73')}`],
    ['absolute target with a doubled slash', `http://management.azure.com/${plain}`],
    ['encoded slash before the name', plain.replace('/spelled', '%2Fspelled')],
    ['encoded first slash', `/%2F${plain.slice(1)}`],
    ['whole path encoded', `/${encodeURIComponent(id)}${version}`],
    ['dots in the query', `${id}?x=/../..&api-version=2023-01-31`],
    ['letter encoded twice', plain.replace('/s', '/%2573'), false],
    ['encoded slash after subscriptions', plain.replace('subscriptions/', 'subscriptions%2F'), false],
    ['encoded slash after the group', plain.replace('/providers', '%2Fproviders'), false],
    ['encoded slash after providers', plain.replace('providers/', 'providers%2F'), false],
    ['encoded slash after the namespace', plain.replace('Identity/', 'Identity%2F'), false],
    ['encoded trailing slash', `${id}%2F${version}`, false],
    ['tripled first slash', `//${plain}`, false],
    ['malformed escape', `${id}%zz${version}`, false],
  ]) await check({ listener: 'arm', label, send: put, spelled, plans: armPlans, throttled: 429, served });

  // Two names that lowercase to the same one address the same group.
  for (const [name, same] of [['fold-\u0130', 'fold-i\u0307'], ['fold-\u039f\u03a3', 'fold-\u03bf\u03c2'], ['fold-K', 'fold-\u212a']]) {
    const at = item => `${sub}/resourceGroups/${encodeURIComponent(item)}?api-version=2021-04-01`;
    assert.equal((await arm('PUT', at(name), { location: 'westus2' })).status, 201);
    for (const spelled of [name, same]) {
      await check({ listener: 'arm', label: `${name} as ${spelled}`, send: path => arm('GET', path), spelled: at(spelled), throttled: 429, served: true,
        plans: [rules('arm', `${sub}/resourceGroups/${name}`), { rules: [{ id: 'name', match: { listener: 'arm', resourceName: name }, effect: { type: 'throttle' } }] }] });
    }
  }

  // The throttling message names the subscription as the handler read it.
  await emulator.plan(armPlans[0]);
  assert.match((await put(plain.replace('/s', '/%73').replace('/0000', '/%30000'))).json.error.message, new RegExp(`for subscription '${tenant}' actor `));

  // The HTTPS listener and the proxy for Azure hostnames pass through the same check.
  const { secure, proxied } = httpsClient(t, emulator), encoded = plain.replace('/s', '/%73');
  for (const [send, host] of [[secure, 'localhost'], [proxied, 'management.azure.com']]) {
    const read = async () => (await send('GET', encoded, { headers: { authorization: 'Bearer globalstack-local-token', host } })).status;
    await emulator.grader('DELETE', '/grader/v1/faults');
    assert.equal(await read(), 200);
    await emulator.plan(armPlans[0]);
    assert.equal(await read(), 429);
    assert.deepEqual(await emulator.hits(), { path: [1, 1] });
  }

  // Type words first is a spelling the handler rewrites to the resource ID.
  await arm('PUT', storageAccount('faultpaths01'), accountBody);
  await settled(arm, storageAccount('faultpaths01'));
  const account = `${group}/providers/Microsoft.Storage/storageAccounts`;
  await check({ listener: 'arm', label: 'type words first', send: path => arm('PUT', path, { properties: {} }), throttled: 429, served: true,
    spelled: `${account}/blobServices/containers/faultpaths01/default/data?api-version=2023-05-01`, plans: [rules('arm', `${account}/faultpaths01/blobServices/default/containers/data`)] });
  // A resource may be named like the word that starts a provider section.
  await check({ listener: 'arm', label: 'a resource named providers', send: put, spelled: `${group}/providers/${type}/providers${version}`, throttled: 429, served: true,
    plans: [{ rules: [{ id: 'type', match: { listener: 'arm', resourceType: type, resourceName: 'providers' }, effect: { type: 'throttle' } }] }] });

  await arm('PUT', vault('fault-paths'), vaultBody);
  const blob = emulator.signed('blob', 'faultpaths01'), queue = emulator.signed('queue', 'faultpaths01'), table = emulator.signed('table', 'faultpaths01');
  const json = { accept: 'application/json;odata=nometadata', 'content-type': 'application/json' };
  assert.equal((await blob('PUT', '/data/dir/note.txt', 'hello', { 'x-ms-blob-type': 'BlockBlob' })).status, 201);
  assert.equal((await queue('PUT', '/jobs')).status, 201);
  assert.equal((await table('POST', '/Tables', '{"TableName":"People"}', json)).status, 201);
  assert.equal((await table('POST', '/People', '{"PartitionKey":"p","RowKey":"r"}', json)).status, 201);
  assert.equal((await emulator.keyVault('fault-paths', 'PUT', '/secrets/api-key?api-version=7.4', { value: 'not-a-real-secret' })).status, 200);
  const entity = "/People(PartitionKey='p',RowKey='r')";
  for (const { listener, path, throttled = 503, send, routed, refused } of [
    { listener: 'blob', path: '/data/dir/note.txt', send: target => blob('GET', target),
      routed: ['/d%61ta/dir/note.txt', '/data/dir%2Fnote.txt', '/data//dir/note.txt/', '/data/x/../dir/note.txt', '//elsewhere/data/dir/note.txt', 'http://elsewhere/data/dir/note.txt', '/faultpaths01/default/data/dir/note.txt'],
      refused: ['/data%2Fdir/note.txt', '/data/dir/note.txt%2F', '/data/dir/note.txt%zz'] },
    { listener: 'queue', path: '/jobs/messages', send: target => queue('GET', target), routed: ['/j%6Fbs/messages', '/jobs/m%65ssages', '/jobs//messages/'], refused: ['/jobs%2Fmessages'] },
    { listener: 'table', path: entity, send: target => table('GET', target, undefined, json), routed: [entity.replace('eo', '%65o'), entity.replace("'p'", "'%70'"), `/x/../${entity}`],
      refused: [entity.replace("'p'", '%27p%27'), `${entity}/`] },
    { listener: 'table', path: '/People', send: target => table('GET', target, undefined, json), routed: ['/People()'], refused: ['/P%65ople', '/People/'] },
    { listener: 'keyVault', path: '/secrets/api-key', throttled: 429, send: target => emulator.keyVault('fault-paths', 'GET', `${target}?api-version=7.4`),
      routed: ['//secrets/api-key/', '///secrets/api-key', '/s%65crets/api-key', '/secrets/%61pi-key', '/secrets//api-key/', '/x/../secrets/api-key'], refused: ['/secrets%2Fapi-key'] },
  ]) {
    for (const [spelled, served] of [...[path, ...routed].map(item => [item, true]), ...refused.map(item => [item, false])]) {
      await check({ listener, label: `${listener} ${spelled}`, send, spelled, plans: [rules(listener, path)], throttled, served });
    }
  }
  // A wildcard also covers a line break, which only shows once the path is decoded.
  assert.equal((await blob('PUT', '/data/line%0Abreak', 'hello', { 'x-ms-blob-type': 'BlockBlob' })).status, 201);
  await check({ listener: 'blob', label: 'encoded line break', send: target => blob('GET', target), spelled: '/data/line%0Abreak', plans: [rules('blob', '/data/*')], throttled: 503, served: true });
});

test('a path rule takes a backslash before a literal wildcard and is refused when it could not match', () => {
  const matching = (match, request) => {
    const plan = createFaultPlan(parseFaultPlan({ rules: [{ match, effect: { type: 'delay', ms: 1 } }] }, ['arm', 'blob', 'table']), { store: () => ({ resources: new Map(), deployments: new Map() }) });
    return plan.request({ method: 'GET', host: 'one.blob.localhost', ...request }) !== null;
  };
  const blob = (path, pathname) => matching({ listener: 'blob', path }, { listener: 'blob', pathname });
  for (const [pattern, pathname, expected] of [
    ['/data/report\\?.txt', '/data/report%3F.txt', true], ['/data/report\\?.txt', '/data/report1.txt', false],
    ['/data/report?.txt', '/data/report%3F.txt', true], ['/data/report?.txt', '/data/report1.txt', true], ['/data/report?.txt', '/data/report.txt', false],
    ['/data/\\*.txt', '/data/*.txt', true], ['/data/\\*.txt', '/data/a.txt', false], ['/data/*.txt', '/data/a/b.txt', true],
    ['/data/%2\\*F', '/data/%252*F', true], ['/data/%2\\*F', '/data/%252xF', false], ['/data/dir\\/', '/data/dir%2F', true], ['/data/dir\\/', '/data/dir', false],
    ['/data/50\\%25', '/data/50%2525', true], ['/data/50\\%25', '/data/50%25', false], ['/data/a\\\\b', '/data/a%5Cb', true], ['/data/50%', '/data/50%25', true],
    ['/data/*a*b', '/data/ab', true], ['/data/*a*b', '/data/ba', false], ['/data/*aa*aa', '/data/aaa', false], ['/data/?', '/data/%F0%9F%98%80', true], ['/data', '/data/a', false], ['*', '/', true], ['/', '/', true],
  ]) assert.equal(blob(pattern, pathname), expected, `${pattern} on ${pathname}`);
  // Names that a handler takes for the same one after lowercasing it: U+0130, the final sigma and the Kelvin sign.
  const folding = [['?', '\u0130'], ['\u0130', '\u0130'], ['\u0130', 'i\u0307'], ['i\u0307', '\u0130'], ['i\u0307', 'I\u0307'], ['i*', 'i\u0307a'], ['i*', '\u0130a', false], ['??', '\u0130', false], ['??', 'i\u0307'], ['???', '\u0130i\u0307'], ['??', '\u0130i\u0307', false],
    ['\u0130??', 'i\u0307i\u0307'], ['?i\u0307', '\u0130\u0130'], ['?i\u0307', '\u0130i\u0307'], ['*\u0130', 'ai\u0307'], ['*i\u0307?', 'a\u0130b'], ['*\u0130*\u0130', 'i\u0307\u0130'], ['*\u0130*\u0130', 'i\u0307', false], ['i?', '\u0130', false], ['i?', 'i\u0307'],
    ['\u0130?', '\u0130a'], ['\u0130', 'i', false],
    ['\u039f\u03a3*', '\u039f\u03a3\u0391'], ['\u039f\u03a3*', '\u039f\u03a3'], ['\u039f\u03a3', '\u03bf\u03c2'], ['*\u03a3', '\u039f\u03a3'], ['\u03bf\u03c2', '\u039f\u03a3'], ['\u03a3', '\u03b1', false],
    ['k', '\u212a'], ['\u212a*', 'Ka']];
  for (const [one, other, hit = true] of folding) assert.equal(blob(`/data/${one}`, `/data/${encodeURIComponent(other)}`), hit, `${one} on ${other}`);
  const identities = 'Microsoft.ManagedIdentity/userAssignedIdentities';
  for (const [resourceName, name, expected] of [['a\\*', 'a*', true], ['a\\*', 'ab', false], ['a*', 'ab', true], ['100\\%', '100%25', true], ...folding.map(([one, other, hit = true]) => [one, encodeURIComponent(other), hit])]) {
    assert.equal(matching({ listener: 'arm', resourceName }, { listener: 'arm', pathname: `${group}/providers/${identities}/${name}` }), expected, `${resourceName} on ${name}`);
  }
  for (const [match, pattern] of [[{ path: '/data/a%20b' }, /decoded text.*\\%/], [{ path: '/data%2Fa' }, /decoded text/], [{ path: '/data/' }, /ends in a slash.*leave it out/],
    [{ path: '/data/a\\b' }, /backslash/], [{ path: '/data/a\\' }, /backslash/], [{ path: '/data/a\\\\%20b' }, /percent-escape/], [{ resourceName: 'a\\' }, /backslash/],
    [{ resourceName: 'kay%20rg' }, /percent-escape/], [{ resourceName: 'kay-rg/' }, /ends in a slash/], [{ resourceType: 'Microsoft.Storage/storageAccounts/' }, /unknown value/], [{ resourceType: 'Microsoft.Storage%2FstorageAccounts' }, /unknown value/]]) {
    assert.throws(() => parseFaultPlan({ rules: [{ match, effect: { type: 'delay', ms: 1 } }] }, ['arm']), error => error.code === 'InvalidFaultPlan' && pattern.test(error.message), JSON.stringify(match));
  }
});

test('file fault rules follow the trailing dot option', () => {
  const plan = createFaultPlan(parseFaultPlan({ rules: [
    { id: 'plain', match: { listener: 'file', path: '/share/dir/report' }, effect: { type: 'delay', ms: 1 } },
    { id: 'dotted', match: { listener: 'file', path: '/share/dir./report.' }, effect: { type: 'delay', ms: 1 } },
  ] }, ['file']), { store: () => ({}) });
  const request = { listener: 'file', method: 'GET', pathname: '/share/Dir./Report%2e' };
  assert.equal(plan.request(request)?.rule, 'plain');
  assert.equal(plan.request({ ...request, allowTrailingDot: 'false' })?.rule, 'plain');
  assert.equal(plan.request({ ...request, allowTrailingDot: 'true' })?.rule, 'dotted');
});

test('a pattern with several wildcards is matched against a long path without delay', () => {
  const plan = createFaultPlan(parseFaultPlan({ rules: [{ match: { path: '*/providers/*/providers/*/locks/x' }, effect: { type: 'delay', ms: 1 } }] }, ['arm']), { store: () => ({}) });
  const started = performance.now();
  assert.equal(plan.request({ listener: 'arm', method: 'GET', pathname: `${group}${'/providers/a'.repeat(1000)}` }), null);
  assert.ok(performance.now() - started < 1000);
});

test('generated spellings that a handler carries out meet the rule for the resource', { timeout: 180000 }, async t => {
  const emulator = await start(t);
  const { arm } = emulator, name = 'kfaultsweep01', authorization = `${group}/providers/Microsoft.Authorization`;
  const ok = async sent => { const response = await sent; assert.ok(response.status < 300, `${response.status} ${response.text}`); return response; };
  await ok(arm('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' }));
  await ok(arm('PUT', storageAccount(name), accountBody));
  await settled(arm, storageAccount(name));
  await ok(arm('PUT', vault('fault-sweep'), vaultBody));
  const definition = `${sub}/providers/Microsoft.Authorization/policyDefinitions/pd`;
  await ok(arm('PUT', `${definition}?api-version=2023-04-01`, { properties: { policyType: 'Custom', mode: 'All', policyRule: { if: { field: 'location', equals: 'mars' }, then: { effect: 'deny' } } } }));
  const key = (await ok(arm('POST', storageAccount(name).replace('?', '/listKeys?')))).json.keys[0].value;
  const [blob, queue, table] = ['blob', 'queue', 'table'].map(service => emulator.signed(service, name, { key }));
  const json = { accept: 'application/json;odata=nometadata', 'content-type': 'application/json' };
  await ok(blob('PUT', '/kdata?restype=container'));
  await ok(blob('PUT', '/kdata/dir/note.txt', 'hello', { 'x-ms-blob-type': 'BlockBlob' }));
  await ok(queue('PUT', '/kjobs'));
  await ok(table('POST', '/Tables', '{"TableName":"Kpeople"}', json));
  await ok(table('POST', '/Kpeople', '{"PartitionKey":"o\'k","RowKey":"r"}', json));
  await ok(emulator.keyVault('fault-sweep', 'PUT', '/secrets/kv-key?api-version=7.4', { value: 'not-a-real-secret' }));

  const escaped = character => [...Buffer.from(character)].map(byte => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join('');
  const kelvin = '%E2%84%AA';
  const spellings = path => {
    const found = new Set([path, path.toUpperCase(), `/%2F${path.slice(1)}`, `/${escaped(path.slice(1))}`, path.replaceAll("''", '%27')]);
    for (const [index, character] of [...path].entries()) {
      // A long path has many letters that are read alike, so only some of them are respelled.
      if (/[-0-9]/.test(character) || (path.length > 60 && index % 10 && /[a-jl-z.]/i.test(character))) continue;
      const turned = character === character.toLowerCase() ? character.toUpperCase() : character.toLowerCase();
      const others = character === '/' ? ['//', '/x/../', '/%2e/', '\\', '%252F', '/%2F'] : [turned];
      if (character === "'") others.push("''", "%27'", '%27%27');
      if (/k/i.test(character)) others.push(kelvin);
      for (const other of [escaped(character), ...others]) found.add(path.slice(0, index) + other + path.slice(index + 1));
    }
    for (const tail of ['/', '/.', '%2F', '()', '%20']) found.add(path + tail);
    return [...found].filter(item => item.startsWith('/'));
  };
  const missed = [];
  let rows = 0;
  const identified = response => response.json?.id;
  // `folded`: the handler also takes the letter that lowercases to k.
  const kv = path => emulator.keyVault('fault-sweep', 'GET', `${path}?api-version=7.4`);
  for (const { listener, path, match = {}, send, identity: resource = () => 'same', expected = 'same', folded = true, few = false } of [
    { listener: 'arm', path: `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/kid`, match: { resourceType: 'Microsoft.ManagedIdentity/userAssignedIdentities', resourceName: 'kid' }, send: path => arm('PUT', `${path}?api-version=2023-01-31`, { location: 'westus2' }) },
    { listener: 'arm', path: `${authorization}/locks/kl`, match: { resourceType: 'Microsoft.Authorization/locks', resourceName: 'kl' }, send: path => arm('PUT', `${path}?api-version=2020-05-01`, { properties: { level: 'CanNotDelete' } }) },
    { listener: 'arm', path: `${authorization}/policyAssignments/kp`, match: { resourceType: 'Microsoft.Authorization/policyAssignments', resourceName: 'kp' }, send: path => arm('PUT', `${path}?api-version=2023-04-01`, { properties: { policyDefinitionId: definition } }) },
  ].map(item => ({ ...item, identity: identified, expected: item.path })).concat([
    { listener: 'blob', path: '/kdata/dir/note.txt', send: path => blob('GET', path) },
    { listener: 'blob', path: '/kdata', send: path => blob('GET', `${path}?restype=container`), folded: false, few: true },
    { listener: 'queue', path: '/kjobs/messages', send: path => queue('GET', path) },
    { listener: 'queue', path: '/kjobs', send: path => queue('GET', `${path}?comp=metadata`), few: true },
    { listener: 'table', path: "/Kpeople(PartitionKey='o''k',RowKey='r')", send: path => table('MERGE', path, '{"PartitionKey":"o\'k","RowKey":"r"}', json), few: true },
    { listener: 'table', path: "/Kpeople(PartitionKey='o''k',RowKey='r')", send: path => table('GET', path, undefined, json), identity: response => response.json?.PartitionKey, expected: "o'k" },
    { listener: 'table', path: '/Kpeople', send: path => table('POST', path, JSON.stringify({ PartitionKey: 'z', RowKey: String(rows += 1) }), json) },
    { listener: 'table', path: '/Kpeople', send: path => table('GET', path, undefined, json), folded: false },
    { listener: 'keyVault', path: '/secrets/kv-key', send: kv, identity: response => /\/secrets\/([^/]+)/.exec(response.json?.id)?.[1], expected: 'kv-key' },
  ])) {
    // A fault is written to the activity log, so one read of the log tells which requests met the rule.
    await emulator.plan({ rules: [{ id: 'sweep', match: { listener, path, ...match }, effect: { type: 'delay', ms: 0 } }] });
    const from = (await emulator.activity()).filter(entry => entry.listener === listener).length, sent = [];
    for (const spelled of spellings(path).filter((item, index) => !few || index % 5 === 0 || item.includes(kelvin) || item.includes('o%27k'))) {
      const response = await send(spelled);
      sent.push({ spelled, status: response.status, carried: response.status < 300 && String(resource(response)).toLowerCase() === expected.toLowerCase() });
    }
    const entries = (await emulator.activity()).filter(entry => entry.listener === listener).slice(from);
    assert.deepEqual(entries.map(entry => entry.status), sent.map(({ status }) => status), `${listener} ${path}`);
    missed.push(...sent.filter(({ carried }, index) => carried && !entries[index].faults).map(({ spelled }) => `${listener} ${path} as ${spelled}`));
    assert.ok(sent.filter(({ carried }) => carried).length > 1, `${listener} ${path}`);
    assert.equal(sent.some(({ spelled, carried }) => carried && spelled.includes(kelvin)), folded, `${listener} ${path}`);
  }
  assert.deepEqual(missed, []);
});

test('an encoded slash in the scope of a lock or a policy assignment does not get past a rule', { timeout: 60000 }, async t => {
  const { arm, grader, plan, hits } = await start(t);
  await arm('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' });
  const definition = `${sub}/providers/Microsoft.Authorization/policyDefinitions/pd`;
  assert.equal((await arm('PUT', `${definition}?api-version=2023-04-01`, { properties: { policyType: 'Custom', mode: 'All', policyRule: { if: { field: 'location', equals: 'mars' }, then: { effect: 'deny' } } } })).status, 201);
  for (const [type, version, body] of [['locks', '2020-05-01', { properties: { level: 'CanNotDelete' } }], ['policyAssignments', '2023-04-01', { properties: { policyDefinitionId: definition } }]]) {
    const id = `${group}/providers/Microsoft.Authorization/${type}/one`, plain = `${id}?api-version=${version}`;
    for (const method of ['PUT', 'DELETE']) {
      for (const match of [{ resourceType: `Microsoft.Authorization/${type}` }, { path: id }]) {
        const at = `${method} ${type} ${JSON.stringify(match)}`;
        await grader('DELETE', '/grader/v1/faults');
        await arm(method === 'PUT' ? 'DELETE' : 'PUT', plain, method === 'PUT' ? undefined : body);
        await plan({ rules: [{ id: 'rule', match: { listener: 'arm', method, ...match }, effect: { type: 'throttle' } }] });
        const sent = await arm(method, plain.replace('resourceGroups/', 'resourceGroups%2F'), method === 'PUT' ? body : undefined);
        assert.ok(sent.status >= 400, `${at}: ${sent.status}`);
        assert.equal((await arm('GET', plain)).status, method === 'PUT' ? 404 : 200, `${at} is not carried out`);
        if (sent.status === 429) assert.deepEqual(await hits(), { rule: [1, 1] }, at);
      }
    }
  }
});

test('a path rule on a resource does not cover the indirect ways to it', { timeout: 60000 }, async t => {
  const emulator = await start(t);
  const { arm, plan, hits } = emulator, name = 'faultlimits01', account = storageAccount(name).split('?')[0];
  await arm('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' });
  await arm('PUT', storageAccount(name), accountBody);
  await settled(arm, storageAccount(name));
  await arm('PUT', vault('fault-limits'), vaultBody);
  const type = 'Microsoft.ManagedIdentity/userAssignedIdentities';
  const deploy = resource => arm('PUT', `${group}/providers/Microsoft.Resources/deployments/${resource}?api-version=2022-09-01`, { properties: { mode: 'Incremental',
    template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [{ type, apiVersion: '2023-01-31', name: resource, location: 'westus2' }] } } });
  const throttle = match => plan({ rules: [{ id: 'rule', match, effect: { type: 'throttle' } }] });
  await throttle({ listener: 'arm', resourceType: type });
  assert.equal((await deploy('one')).status, 201);
  assert.deepEqual(await hits(), { rule: [0, 0] });
  await plan({ rules: [{ id: 'rule', match: { resourceType: type }, effect: { type: 'failProvisioning', code: 'Conflict', message: 'No.' } }] });
  await deploy('two');
  assert.deepEqual(await hits(), { rule: [1, 1] });

  const keys = `${account}/listKeys?api-version=2023-05-01`, tags = `${account}/providers/Microsoft.Resources/tags/default?api-version=2021-04-01`;
  const merge = () => arm('PATCH', tags, { operation: 'Merge', properties: { tags: { a: 'b' } } });
  await throttle({ listener: 'arm', path: account });
  assert.deepEqual([(await arm('POST', keys)).status, (await merge()).status], [200, 200]);
  await throttle({ listener: 'arm', resourceType: 'Microsoft.Storage/storageAccounts' });
  assert.deepEqual([(await arm('POST', keys)).status, (await merge()).status], [429, 200]);
  await throttle({ listener: 'arm', resourceType: 'Microsoft.Resources/tags' });
  assert.equal((await merge()).status, 429);

  await emulator.grader('DELETE', '/grader/v1/faults');
  const secret = await emulator.keyVault('fault-limits', 'PUT', '/secrets/one?api-version=7.4', { value: 'not-a-real-secret' });
  const versioned = `${new URL(secret.json.id).pathname}?api-version=7.4`;
  await throttle({ listener: 'keyVault', path: '/secrets/one' });
  assert.equal((await emulator.keyVault('fault-limits', 'GET', versioned)).status, 200);
  await throttle({ listener: 'keyVault', path: '/secrets/one*' });
  assert.equal((await emulator.keyVault('fault-limits', 'GET', versioned)).status, 429);

  const table = emulator.signed('table', name), json = { accept: 'application/json;odata=nometadata', 'content-type': 'application/json' };
  await emulator.grader('DELETE', '/grader/v1/faults');
  assert.equal((await table('POST', '/Tables', '{"TableName":"People"}', json)).status, 201);
  const batch = ['--batch_a', 'Content-Type: multipart/mixed; boundary=changeset_b', '', '--changeset_b', 'Content-Type: application/http', 'Content-Transfer-Encoding: binary', '',
    `POST http://${name}.table.core.windows.net/People HTTP/1.1`, 'Content-Type: application/json', 'Accept: application/json;odata=minimalmetadata', 'Prefer: return-no-content', 'DataServiceVersion: 3.0;', '',
    '{"PartitionKey":"p","RowKey":"r"}', '--changeset_b--', '--batch_a--', ''].join('\r\n');
  const send = () => table('POST', '/$batch', batch, { ...json, 'content-type': 'multipart/mixed; boundary=batch_a' });
  await throttle({ listener: 'table', path: '/People*' });
  assert.match((await send()).text, /204 No Content/);
  assert.deepEqual(await hits(), { rule: [0, 0] });
  await throttle({ listener: 'table', path: '/$batch' });
  assert.equal((await send()).status, 503);
});

test('a request routed by Host on the management port meets the rules of the listener that answers it, and is recorded under it', { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-fault-hosts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const emulator = await start(t, { env: { GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: directory, GLOBALSTACK_AZURE_PROXY: 'strict' } });
  const { arm, ports } = emulator, name = 'faulthosts01';
  await arm('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' });
  await arm('PUT', storageAccount(name), accountBody);
  await settled(arm, storageAccount(name));
  await arm('PUT', vault('fault-hosts'), vaultBody);
  assert.equal((await emulator.keyVault('fault-hosts', 'PUT', '/secrets/api-key?api-version=7.4', { value: 'not-a-real-secret' })).status, 200);
  const nometadata = { accept: 'application/json;odata=nometadata', 'content-type': 'application/json' };
  // The first segment is `subscriptions`, so that a management rule would match the path if the request counted as one.
  assert.equal((await emulator.signed('blob', name)('PUT', '/subscriptions?restype=container')).status, 201);
  assert.equal((await emulator.signed('blob', name)('PUT', '/subscriptions/note.txt', 'hello', { 'x-ms-blob-type': 'BlockBlob' })).status, 201);
  assert.equal((await emulator.signed('queue', name)('PUT', '/jobs')).status, 201);
  assert.equal((await emulator.signed('table', name)('POST', '/Tables', '{"TableName":"People"}', nometadata)).status, 201);

  const { secure, proxied } = httpsClient(t, emulator);
  const plain = (...args) => emulator.request(ports.arm, ...args);
  const bearer = { authorization: 'Bearer globalstack-local-token' };
  const requests = {
    blob: route => emulator.signed('blob', name, route)('GET', '/subscriptions/n%6Fte.txt'),
    queue: route => emulator.signed('queue', name, route)('GET', '/j%6Fbs/messages'),
    table: route => emulator.signed('table', name, route)('GET', '/People()', undefined, nometadata),
    keyVault: ({ host, send }) => send('GET', '/s%65crets/api-key?api-version=7.4', { headers: { ...bearer, host } }),
  };
  const paths = { blob: '/subscriptions/note.txt', queue: '/jobs/messages', table: '/People', keyVault: '/secrets/api-key' };
  for (const [listener, ask] of Object.entries(requests)) {
    const local = listener === 'keyVault' ? 'fault-hosts.vault.localhost' : `${name}.${listener}.localhost`;
    const azure = listener === 'keyVault' ? 'fault-hosts.vault.azure.net' : `${name}.${listener}.core.windows.net`;
    for (const [label, route] of Object.entries({ plain: { host: `${local}:${ports.arm}`, send: plain }, https: { host: local, send: secure }, proxy: { host: azure, send: proxied } })) {
      const at = `${listener} over ${label}`;
      await emulator.grader('DELETE', '/grader/v1/faults');
      assert.equal((await ask(route)).status, 200, at);
      await emulator.plan({ rules: [{ id: 'management', match: { listener: 'arm', path: paths[listener] }, effect: { type: 'error', status: 500 } },
        { id: 'service', match: { listener, path: paths[listener] }, effect: { type: 'throttle' }, times: 1 }] });
      const throttled = listener === 'keyVault' ? 429 : 503;
      assert.equal((await ask(route)).status, throttled, at);
      assert.deepEqual(await emulator.hits(), { management: [0, 0], service: [1, 1] }, at);
      const last = (await emulator.activity()).at(-1);
      assert.deepEqual([last.listener, last.status, last.operation, last.resourceId, last.faults], [listener, throttled, null, null, [{ rule: 'service', effect: 'throttle' }]], at);
    }
  }

  // The proxy hands other data-plane hostnames to their own listener, and management requests stay with the management API.
  await emulator.plan({ rules: [{ id: 'configuration', match: { listener: 'appConfiguration', path: '/kv/*' }, effect: { type: 'delay', ms: 1 } }] });
  await proxied('GET', '/kv/some?api-version=1.0', { headers: { host: 'fault-hosts-store.azconfig.io' } });
  assert.deepEqual(await emulator.hits(), { configuration: [1, 1] });
  assert.equal((await emulator.activity()).at(-1).listener, 'appConfiguration');
  assert.equal((await proxied('GET', `${group}?api-version=2021-04-01`, { headers: { ...bearer, host: 'management.azure.com' } })).status, 200);
  assert.equal((await emulator.activity()).at(-1).listener, 'arm');

  for (const [listener, path, status] of [['file', '/share', 401], ['dfs', '/data', 404]]) {
    const host = `${name}.${listener}.localhost`;
    await emulator.plan({ rules: [
      { id: 'management', match: { listener: 'arm', path }, effect: { type: 'delay', ms: 1 } },
      { id: 'service', match: { listener, path }, effect: { type: 'delay', ms: 1 } },
    ] });
    assert.equal((await plain('GET', path, { headers: { host } })).status, status, host);
    assert.deepEqual(await emulator.hits(), { management: [0, 0], service: [1, 1] }, host);
    assert.equal((await emulator.activity()).at(-1).listener, listener, host);
  }

  // The registry has no listener name.
  for (const host of ['faulthosts.azurecr.io', 'localhost']) {
    await emulator.plan({ rules: [{ id: 'management', match: { listener: 'arm', path: '/v2' }, effect: { type: 'delay', ms: 1 } }] });
    const answered = await plain('GET', '/v2/', { headers: { host } });
    assert.ok([401, 404].includes(answered.status), `${host}: ${answered.status}`);
    assert.deepEqual(await emulator.hits(), { management: [1, 1] }, host);
    assert.equal((await emulator.activity()).at(-1).listener, 'arm', host);
  }
});
