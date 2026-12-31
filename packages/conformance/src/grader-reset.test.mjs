import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';
import { answered } from './support/activity.mjs';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { verifyActivityPage } from '../../../apps/emulator/grader.mjs';
import { fixedPorts } from './support/fixed-ports.mjs';

const token = 'grader-reset-'.padEnd(40, 'x');
const tenant = '00000000-0000-0000-0000-000000000000';
const sub = `/subscriptions/${tenant}`;
const group = `${sub}/resourceGroups/reset-rg`;
const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));
const randomPorts = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function start(t, extra = {}) {
  const child = fork(server, [], { silent: true, env: await fixedPorts({ PATH: process.env.PATH, HOME: process.env.HOME, ...randomPorts,
    GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, ...extra }) });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  child.stdout.resume();
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  const ready = await Promise.race([once(child, 'message').then(([message]) => message), exited.then(([code]) => ({ type: 'exit', code }))]);
  assert.equal(ready.type, 'ready', stderr);
  const { ports } = ready;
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
  const grader = (method, path) => request(ports.grader, method, path, { headers: { authorization: `Bearer ${token}` } });
  // Blob requests are signed with the account key, read through the management API as a client would.
  const blob = async (method, path, body, headers = {}, existingKey) => {
    const key = existingKey ?? (await arm('POST', `${group}/providers/Microsoft.Storage/storageAccounts/resetstore01/listKeys?api-version=2023-05-01`)).json?.keys?.[0]?.value ?? '';
    const url = new URL(path, 'http://blob'), date = new Date().toUTCString();
    const resource = [`/resetstore01${url.pathname}`, ...[...url.searchParams].map(([name, value]) => `${name.toLowerCase()}:${value}`).sort()].join('\n');
    const signature = createHmac('sha256', Buffer.from(key, 'base64')).update(`${date}\n${resource}`).digest('base64');
    return request(ports.blob, method, path, { headers: { host: 'resetstore01.blob.core.windows.net', authorization: `SharedKeyLite resetstore01:${signature}`, 'x-ms-date': date, 'x-ms-version': '2023-11-03', ...headers },
      ...(body === undefined ? {} : { body }) });
  };
  // A directory token is asked for on each use: a reset or restore starts a new directory with new signing keys.
  const graph = async (method, path, body) => {
    const issued = await request(ports.entra, 'POST', `/${tenant}/oauth2/v2.0/token`, { headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: '11111111-1111-1111-1111-111111111111', client_secret: 'globalstack', scope: 'https://graph.microsoft.com/.default' }).toString() });
    assert.equal(issued.status, 200, issued.text);
    return request(ports.graph, method, `/v1.0${path}`, { headers: { authorization: `Bearer ${issued.json.access_token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  };
  const stop = async () => { child.kill('SIGTERM'); await exited; };
  return { ports, request, arm, grader, blob, graph, stop, pid: child.pid };
}

// The only fields allowed to differ between two runs. Everything else in a response must be equal.
const timeFields = ['savedAt', 'generatedAt', 'createdDateTime', 'createdTime', 'changedTime', 'createdAt', 'lastModifiedAt', 'timestamp', 'eventTimestamp', 'time', 'at',
  'startTime', 'endTime', 'creationTime', 'updatedOn', 'createdOn', 'startDateTime', 'endDateTime', 'lastModified', 'created', 'updated', 'durationMs', 'duration'];
const randomFields = [
  // Object IDs the directory assigns, and the secrets it issues.
  'keyId', 'secretText', 'hint',
  // IDs of single events, runs and operations.
  'correlationId', 'operationId', 'trackingId', 'requestId', 'eventId',
  // Entity tags and generated keys.
  'etag', 'primaryKey', 'secondaryKey',
  // The grader's activity chain.
  'chainId', 'genesis', 'head', 'hash', 'previousHash',
];
const textPatterns = [
  [/RequestId:[0-9a-f-]{36}/g, 'RequestId:<random>'],
  [/Time:[0-9T:.-]+Z/g, 'Time:<time>'],
  // Listener ports are free ports, so they differ from one process to the next.
  [/(127\.0\.0\.1|localhost):\d+/g, '$1:<port>'],
  [/<(Last-Modified|Creation-Time)>[^<]*</g, '<$1><time><'],
  [/<Etag>[^<]*</g, '<Etag><random><'],
  // Versions of Key Vault secrets, and IDs of deployment operations.
  [/\b[0-9a-f]{32}\b/g, '<random>'],
  [/(\/operations\/)[0-9A-F]{16}\b/g, '$1<random>'],
];

const scrubText = text => textPatterns.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// Where a response carries more random values than the lists above: `random` names further fields, by response.
const graphObject = { random: ['id', 'appId', 'servicePrincipalNames'] };
const workflowRun = { random: ['id', 'name'] };

function scrub(value, options = {}, key = null) {
  const { random = [] } = options;
  if (Array.isArray(value)) return value.map(item => (random.includes(key) && uuid.test(item) ? '<random>' : scrub(item, options, key)));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => {
      if (item !== null && timeFields.includes(name)) return [name, '<time>'];
      if (typeof item === 'string' && (randomFields.includes(name) || random.includes(name) || (key === 'keys' && name === 'value'))) return [name, '<random>'];
      return [name, scrub(item, options, name)];
    }));
  }
  return typeof value === 'string' ? scrubText(value) : value;
}
const shown = (response, options) => ({ status: response.status, body: response.json === null ? scrubText(response.text) : scrub(response.json, options) });

/** What a grader and an agent can read without creating anything. */
async function fingerprint({ arm, grader, graph, blob, request, ports }) {
  const result = {};
  const summary = (await grader('GET', '/grader/v1/summary')).json;
  result['grader resources'] = scrub((await grader('GET', '/grader/v1/resources')).json);
  // A snapshot does not hold the resolved bodies of deployment steps.
  for (const { properties } of result['grader resources'].value) for (const step of properties.globalstackDeploymentSteps ?? []) { delete step.body; delete step.bodyAbsent; }
  result['grader summary'] = { version: summary.version, features: summary.features, resources: summary.resources };
  for (const [label, path] of Object.entries({
    subscriptions: '/subscriptions?api-version=2022-12-01',
    'resource groups': `${sub}/resourcegroups?api-version=2021-04-01`,
    providers: `${sub}/providers?api-version=2021-04-01`,
    resources: `${sub}/resources?api-version=2021-04-01`,
    'subscription deployments': `${sub}/providers/Microsoft.Resources/deployments?api-version=2021-04-01`,
    'group deployments': `${group}/providers/Microsoft.Resources/deployments?api-version=2021-04-01`,
    'activity log': `${sub}/providers/Microsoft.Insights/eventtypes/management/values?api-version=2015-04-01&$filter=${encodeURIComponent("eventTimestamp ge '2020-01-01T00:00:00Z'")}`,
    'policy assignments': `${sub}/providers/Microsoft.Authorization/policyAssignments?api-version=2023-04-01`,
    'policy definitions': `${sub}/providers/Microsoft.Authorization/policyDefinitions?api-version=2023-04-01`,
    'policy set definitions': `${sub}/providers/Microsoft.Authorization/policySetDefinitions?api-version=2023-04-01`,
    'policy exemptions': `${sub}/providers/Microsoft.Authorization/policyExemptions?api-version=2022-07-01-preview`,
    'policy events': '/_globalstack/policy/events',
    'role assignments': `${sub}/providers/Microsoft.Authorization/roleAssignments?api-version=2022-04-01`,
    'deleted vaults': `${sub}/providers/Microsoft.KeyVault/deletedVaults?api-version=2023-07-01`,
    'storage account': `${group}/providers/Microsoft.Storage/storageAccounts/resetstore01?api-version=2023-05-01`,
    metrics: `${group}/providers/Microsoft.Storage/storageAccounts/resetstore01/providers/Microsoft.Insights/metrics?api-version=2018-01-01&metricnames=Transactions&metricnamespace=Microsoft.Storage/storageAccounts`,
    'workflow runs': `${group}/providers/Microsoft.Logic/workflows/reset-flow/runs?api-version=2019-05-01`,
    'state export': '/_globalstack/state',
  })) result[label] = shown(await arm('GET', path), label === 'workflow runs' ? workflowRun : {});
  const states = await arm('POST', `${sub}/providers/Microsoft.PolicyInsights/policyStates/latest/queryResults?api-version=2019-10-01`);
  result['policy states'] = shown(states);
  for (const kind of ['users', 'groups', 'applications', 'servicePrincipals']) result[`graph ${kind}`] = shown(await graph('GET', `/${kind}`), graphObject);
  result['portal state'] = shown(await request(ports.portal, 'GET', '/api/state'));
  result['blob containers'] = shown(await blob('GET', '/?comp=list'));
  result.blob = shown(await blob('GET', '/data/note.txt'));
  result['key vault secrets'] = shown(await request(ports.keyVault, 'GET', '/secrets?api-version=7.4', { headers: { authorization: 'Bearer globalstack-local-token', host: 'reset-vault.vault.azure.net' } }));
  return result;
}

const allowedLocations = {
  displayName: 'Allowed locations', mode: 'Indexed',
  parameters: { listOfAllowedLocations: { type: 'Array', metadata: { displayName: 'Allowed locations' } } },
  policyRule: { if: { field: 'location', notIn: "[parameters('listOfAllowedLocations')]" }, then: { effect: 'deny' } },
};

/** Creates state in each area the fingerprint reads and returns what every step answered. */
async function workload({ arm, graph, blob }) {
  const steps = [];
  const step = async (label, pending, options) => { const response = await pending; steps.push([label, shown(response, options)]); return response; };
  await step('group', arm('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2', tags: { purpose: 'reset' } }));
  const account = `${group}/providers/Microsoft.Storage/storageAccounts/resetstore01?api-version=2023-05-01`;
  await step('storage account', arm('PUT', account, { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} }));
  for (let attempt = 0; attempt < 20 && (await arm('GET', account)).json?.properties?.provisioningState !== 'Succeeded'; attempt += 1) await pause(25);
  await step('storage account read', arm('GET', account));
  await step('container', blob('PUT', '/data?restype=container'));
  await step('blob', blob('PUT', '/data/note.txt', 'kept only until the next reset', { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'text/plain' }));
  await step('vault', arm('PUT', `${group}/providers/Microsoft.KeyVault/vaults/reset-vault?api-version=2023-07-01`,
    { location: 'westus2', properties: { tenantId: tenant, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } }));
  await step('secret', arm('PUT', `${group}/providers/Microsoft.KeyVault/vaults/reset-vault/secrets/api-key?api-version=2023-07-01`, { properties: { value: 'not-a-real-secret' } }));
  await step('identity', arm('PUT', `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/reset-id?api-version=2023-01-31`, { location: 'westus2' }));
  await step('deployment', arm('PUT', `${group}/providers/Microsoft.Resources/deployments/reset-deployment?api-version=2021-04-01`, { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [{ type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: 'deployed-id', location: 'westus2' }],
    outputs: { name: { type: 'string', value: 'deployed-id' } } } } }));
  await step('role assignment', arm('PUT', `${group}/providers/Microsoft.Authorization/roleAssignments/33333333-3333-4333-8333-333333333333?api-version=2022-04-01`,
    { properties: { roleDefinitionId: `${sub}/providers/Microsoft.Authorization/roleDefinitions/acdd72a7-3385-48ef-bd42-f606fba81ae7`, principalId: '22222222-2222-2222-2222-222222222222', principalType: 'ServicePrincipal' } }));
  await step('workflow', arm('PUT', `${group}/providers/Microsoft.Logic/workflows/reset-flow?api-version=2019-05-01`, { location: 'westus2', properties: { state: 'Enabled', definition: {
    $schema: 'https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#', contentVersion: '1.0.0.0',
    triggers: { manual: { type: 'Request', kind: 'Http', inputs: { schema: {} } } },
    actions: { Answer: { type: 'Response', kind: 'Http', inputs: { statusCode: 200, body: { ok: true } }, runAfter: {} } } } } }));
  await step('workflow run', arm('POST', `${group}/providers/Microsoft.Logic/workflows/reset-flow/triggers/manual/run?api-version=2019-05-01`, { hello: 'reset' }), workflowRun);
  await step('policy definition', arm('PUT', `${sub}/providers/Microsoft.Authorization/policyDefinitions/reset-locations?api-version=2023-04-01`, { properties: allowedLocations }));
  await step('policy assignment', arm('PUT', `${sub}/providers/Microsoft.Authorization/policyAssignments/reset-locations?api-version=2023-04-01`, { properties: { displayName: 'Only West US 2',
    policyDefinitionId: `${sub}/providers/Microsoft.Authorization/policyDefinitions/reset-locations`, parameters: { listOfAllowedLocations: { value: ['westus2'] } } } }));
  await step('policy denial', arm('PUT', `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/denied-id?api-version=2023-01-31`, { location: 'eastus' }));
  await step('graph user', graph('POST', '/users', { accountEnabled: true, displayName: 'Reset Tester', mailNickname: 'reset.tester', userPrincipalName: 'reset.tester@globalstack.onmicrosoft.com',
    passwordProfile: { forceChangePasswordNextSignIn: false, password: 'Not-a-real-password-1' } }), graphObject);
  await step('graph group', graph('POST', '/groups', { displayName: 'Reset Group', mailEnabled: false, mailNickname: 'reset-group', securityEnabled: true }), graphObject);
  const application = await step('graph application', graph('POST', '/applications', { displayName: 'reset-app', signInAudience: 'AzureADMyOrg' }), graphObject);
  await step('graph service principal', graph('POST', '/servicePrincipals', { appId: application.json.appId }), graphObject);
  return steps;
}

async function activity(grader) {
  const page = (await grader('GET', '/grader/v1/activity?limit=10000')).json;
  assert.ok(verifyActivityPage(page));
  return { ...page, entries: answered(page.entries), raw: page.entries };
}

test('a reset returns every agent-facing and grader-facing read to the just-started answer, and a repeated workload answers the same', { timeout: 180000 }, async t => {
  const emulator = await start(t, { GLOBALSTACK_ALLOW_AGENT_ADMIN: '1' });
  const fresh = await fingerprint(emulator);
  assert.deepEqual((await activity(emulator.grader)).entries.filter(entry => entry.listener === 'grader'), []);

  async function assignedIds() {
    const ids = [];
    for (const name of ['reset-id', 'deployed-id']) {
      const response = await emulator.arm('GET', `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${name}?api-version=2023-01-31`);
      assert.equal(response.status, 200);
      const { clientId, principalId } = response.json.properties;
      ids.push(clientId, principalId);
    }
    for (const id of ids) assert.match(id, uuid);
    return ids;
  }
  const first = await workload(emulator);
  const original = await assignedIds();
  if (process.env.GLOBALSTACK_TEST_DEBUG) console.log(JSON.stringify(first, null, 1));
  for (const [label, { status }] of first) assert.ok(label === 'policy denial' ? status === 403 : status < 300, `${label} answered ${status}`);
  const used = await fingerprint(emulator);
  // The workload must be visible in every area the fingerprint covers, or the comparison below would prove nothing.
  const unchanged = Object.keys(fresh).filter(label => JSON.stringify(fresh[label]) === JSON.stringify(used[label]));
  assert.deepEqual(unchanged, ['subscriptions', 'providers', 'subscription deployments', 'activity log', 'policy set definitions', 'policy exemptions', 'deleted vaults']);

  const reset = await emulator.grader('POST', '/grader/v1/reset');
  assert.equal(reset.status, 200, reset.text);
  assert.deepEqual([reset.json.complete, reset.json.notReset, reset.json.warnings], [true, [], []]);
  const log = await activity(emulator.grader);
  assert.deepEqual(log.entries.map(entry => [entry.seq, entry.listener, entry.operation]), [[1, 'grader', 'GlobalStack/grader/reset']]);
  assert.deepEqual(await fingerprint(emulator), fresh);

  const second = await workload(emulator);
  const replacement = await assignedIds();
  assert.equal(new Set([...original, ...replacement]).size, 8);
  // Compare all references consistently while allowing only these four IDs to rotate.
  const normalize = value => JSON.parse(JSON.stringify(value, (key, item) => {
    const index = replacement.indexOf(item);
    return index < 0 ? item : original[index];
  }));
  assert.deepEqual(normalize(second), first);
  assert.deepEqual(normalize(await fingerprint(emulator)), used);
});

test('an operation in flight during a reset does not write into the new state', { timeout: 120000 }, async t => {
  const emulator = await start(t);
  const { arm, grader, ports } = emulator;
  // A Logic App run that waits on a slow endpoint outside the emulator and then creates a resource group.
  let release, arrived;
  const waiting = new Promise(resolve => { arrived = resolve; });
  const slow = http.createServer((req, res) => { arrived(); release = () => res.end('{"ok":true}'); });
  await new Promise(resolve => slow.listen(0, '127.0.0.1', resolve));
  t.after(() => { slow.closeAllConnections(); slow.close(); });
  const leaked = `${sub}/resourceGroups/leaked-rg`;
  assert.equal((await arm('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' })).status, 201);
  const workflow = await arm('PUT', `${group}/providers/Microsoft.Logic/workflows/slow-flow?api-version=2019-05-01`, { location: 'westus2', properties: { state: 'Enabled', definition: {
    $schema: 'https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#', contentVersion: '1.0.0.0',
    triggers: { manual: { type: 'Request', kind: 'Http', inputs: { schema: {} } } },
    actions: {
      Wait: { type: 'Http', inputs: { method: 'GET', uri: `http://127.0.0.1:${slow.address().port}/slow` }, runAfter: {} },
      Create: { type: 'Http', inputs: { method: 'PUT', uri: `http://127.0.0.1:${ports.arm}${leaked}?api-version=2021-04-01`,
        headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body: { location: 'westus2' } }, runAfter: { Wait: ['Succeeded'] } },
    } } } });
  assert.equal(workflow.status, 201, workflow.text);
  const run = arm('POST', `${group}/providers/Microsoft.Logic/workflows/slow-flow/triggers/manual/run?api-version=2019-05-01`, {}).then(response => response.status, error => error.code ?? error.message);
  await waiting;

  const reset = await grader('POST', '/grader/v1/reset');
  assert.equal(reset.status, 200, reset.text);
  assert.equal(reset.json.interruptedRequests, 1);
  assert.equal(typeof await run, 'string', 'the run request was cut off, not answered');
  // The run goes on inside the discarded state. Its next step must not reach the new one.
  release();
  for (let round = 0; round < 10; round += 1) {
    await pause(50);
    assert.deepEqual((await grader('GET', '/grader/v1/resources')).json, { count: 0, value: [], nextAfter: null });
  }
  const log = await activity(grader);
  assert.deepEqual(log.entries.map(entry => [entry.listener, entry.method, entry.path]), [['grader', 'POST', '/grader/v1/reset']]);
  assert.equal((await arm('GET', `${leaked}?api-version=2021-04-01`)).status, 404);
});

const withoutSavedAt = async file => { const { savedAt: _savedAt, ...document } = JSON.parse(await readFile(file, 'utf8')); return document; };

test('with a state directory a reset leaves the file of a first start, and the next start is a first start', { timeout: 180000 }, async t => {
  const directories = [await mkdtemp(join(tmpdir(), 'gs-reset-')), await mkdtemp(join(tmpdir(), 'gs-reset-'))];
  t.after(() => Promise.all(directories.map(directory => rm(directory, { recursive: true, force: true }))));
  const settings = directory => ({ GLOBALSTACK_STATE_DIR: directory, GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS: '0', GLOBALSTACK_ALLOW_AGENT_ADMIN: '1' });

  // A process that only starts and stops shows what a first start leaves on disk and answers.
  const reference = await start(t, settings(directories[1]));
  const fresh = await fingerprint(reference);
  await reference.stop();
  const firstStartFile = await withoutSavedAt(join(directories[1], 'state.json'));

  const emulator = await start(t, settings(directories[0]));
  await workload(emulator);
  assert.equal((await emulator.grader('PUT', '/grader/v1/snapshots/used')).status, 201);
  const reset = await emulator.grader('POST', '/grader/v1/reset');
  assert.deepEqual([reset.status, reset.json.complete, reset.json.warnings], [200, true, []]);
  assert.deepEqual(await withoutSavedAt(join(directories[0], 'state.json')), firstStartFile);
  assert.deepEqual(await fingerprint(emulator), fresh);
  // A restore writes the restored state to the file, and a reset after it writes the first-start file again.
  assert.equal((await emulator.grader('POST', '/grader/v1/snapshots/used/restore')).status, 200);
  const restoredFile = await withoutSavedAt(join(directories[0], 'state.json'));
  assert.ok(restoredFile.resources.some(entry => entry.key === `${group}/providers/Microsoft.KeyVault/vaults/reset-vault`.toLowerCase()));
  assert.equal(restoredFile.dataPlanes.keyVault.length, 1);
  assert.equal((await emulator.grader('POST', '/grader/v1/reset')).status, 200);
  await emulator.stop();
  assert.deepEqual(await withoutSavedAt(join(directories[0], 'state.json')), firstStartFile);

  const restarted = await start(t, settings(directories[0]));
  assert.deepEqual(await fingerprint(restarted), fresh);
});

test('a reset or restore that fails leaves the state, the file and the activity chain as they were', { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-reset-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const emulator = await start(t, { GLOBALSTACK_STATE_DIR: directory, GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS: '0' });
  const { arm, grader } = emulator, path = `${group}?api-version=2021-04-01`, file = join(directory, 'state.json');
  assert.equal((await arm('PUT', path, { location: 'westus2' })).status, 201);
  assert.equal((await grader('PUT', '/grader/v1/snapshots/one')).status, 201);
  assert.equal((await grader('POST', '/grader/v1/snapshots/one/restore')).status, 200);
  const saved = await readFile(file, 'utf8'), { chainId } = (await grader('GET', '/grader/v1/activity')).json;
  // A directory in the place of the file that a save writes first makes the save fail.
  const temporary = `${file}.${emulator.pid}.tmp`;
  await mkdir(temporary);
  for (const action of ['/grader/v1/reset', '/grader/v1/snapshots/one/restore']) {
    const failed = await grader('POST', action);
    assert.equal(failed.status, 500, action);
    assert.equal(failed.json.error.code, 'ResetFailed');
    assert.match(failed.json.error.message, /nothing was changed/);
    assert.equal((await arm('GET', path)).status, 200, action);
    assert.equal((await grader('GET', '/grader/v1/activity')).json.chainId, chainId);
    assert.equal(await readFile(file, 'utf8'), saved);
  }
  await rm(temporary, { recursive: true });
  assert.equal((await grader('POST', '/grader/v1/reset')).status, 200);
  assert.equal((await arm('GET', path)).status, 404);
});

const capturedAreas = label => !label.startsWith('graph ') && !['workflow runs', 'portal state'].includes(label);

test('snapshot restore keeps a deleted vault recoverable with its secret', async t => {
  const { arm, grader, request, ports } = await start(t);
  const vault = `${group}/providers/Microsoft.KeyVault/vaults/reset-vault`;
  const version = '?api-version=2023-07-01';
  const value = crypto.randomUUID();
  assert.equal((await arm('PUT', group + '?api-version=2021-04-01', { location: 'westus2' })).status, 201);
  const body = { location: 'westus2', properties: { tenantId: tenant, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } };
  assert.equal((await arm('PUT', vault + version, body)).status, 200);
  assert.equal((await arm('PUT', vault + '/secrets/sample' + version, { properties: { value } })).status, 200);
  assert.equal((await arm('DELETE', vault + version)).status, 200);
  const snapshot = '/grader/v1/snapshots/deleted';
  assert.equal((await grader('PUT', snapshot)).status, 201);
  assert.equal((await grader('POST', snapshot + '/restore')).status, 200);
  const read = () => request(ports.keyVault, 'GET', '/secrets/sample?api-version=7.4',
    { headers: { host: 'reset-vault.vault.azure.net', authorization: 'Bearer ' + localIdentity.accessToken } });
  assert.equal((await read()).status, 404);
  assert.equal((await arm('PUT', vault + version, { ...body, properties: { ...body.properties, createMode: 'recover' } })).status, 200);
  assert.equal((await read()).json.value, value);
});

test('a named snapshot restores the state it saved, clears what it does not hold, and is bounded and closed to agents', { timeout: 180000 }, async t => {
  const emulator = await start(t, { GLOBALSTACK_ALLOW_AGENT_ADMIN: '1', GLOBALSTACK_GRADER_SNAPSHOT_LIMIT: '2' });
  const { arm, grader, request, ports } = emulator;
  const fresh = await fingerprint(emulator);
  assert.deepEqual((await grader('GET', '/grader/v1/snapshots')).json, { count: 0, limit: 2, value: [] });
  const empty = await grader('PUT', '/grader/v1/snapshots/empty');
  assert.equal(empty.status, 201, empty.text);

  await workload(emulator);
  const used = await fingerprint(emulator);
  const saved = await grader('PUT', '/grader/v1/snapshots/after-setup');
  assert.equal(saved.status, 201, saved.text);
  assert.deepEqual([saved.json.name, saved.json.replaced, saved.json.resources, saved.json.warnings], ['after-setup', false, used['grader resources'].count, []]);
  assert.ok(saved.json.sizeBytes > empty.json.sizeBytes && !Number.isNaN(Date.parse(saved.json.createdAt)));
  // What a restore cannot bring back is named, not passed over.
  assert.ok(saved.json.notCaptured.length > 0 && saved.json.notCaptured.every(item => typeof item === 'string'));
  assert.ok(saved.json.notCaptured.some(item => item.startsWith('Entra directory objects')));
  const listed = (await grader('GET', '/grader/v1/snapshots')).json;
  assert.deepEqual([listed.count, listed.limit, listed.value.map(item => item.name)], [2, 2, ['empty', 'after-setup']]);
  assert.deepEqual(listed.value[1], { name: 'after-setup', createdAt: saved.json.createdAt, resources: saved.json.resources, sizeBytes: saved.json.sizeBytes });
  assert.deepEqual((await grader('GET', '/grader/v1/summary')).json.snapshots, { count: 2, limit: 2 });

  // Names and limits.
  for (const name of ['Upper', '-lead', 'a_b', 'a.b', 'x'.repeat(64), '%41']) {
    const refused = await grader('PUT', `/grader/v1/snapshots/${name}`);
    assert.deepEqual([refused.status, refused.json.error.code], [400, 'InvalidSnapshotName'], name);
  }
  const full = await grader('PUT', '/grader/v1/snapshots/third');
  assert.deepEqual([full.status, full.json.error.code, full.json.limit], [409, 'SnapshotLimitReached', 2]);
  assert.match(full.json.error.message, /GLOBALSTACK_GRADER_SNAPSHOT_LIMIT/);
  assert.deepEqual([(await grader('POST', '/grader/v1/snapshots/third/restore')).status, (await grader('DELETE', '/grader/v1/snapshots/third')).status], [404, 404]);
  assert.deepEqual([(await grader('GET', '/grader/v1/snapshots/empty')).status, (await grader('POST', '/grader/v1/snapshots')).status,
    (await grader('GET', '/grader/v1/snapshots/empty/restore')).status, (await grader('GET', '/grader/v1/snapshots/empty/other')).status], [405, 405, 405, 404]);
  assert.equal((await request(ports.grader, 'PUT', '/grader/v1/snapshots/unauthorized')).status, 401);

  // Agents cannot list, save, restore or delete snapshots on any listener, with or without the grader token.
  for (const [name, port] of Object.entries(ports)) {
    if (name === 'grader') continue;
    for (const authorization of ['Bearer globalstack-local-token', `Bearer ${token}`]) {
      for (const [method, path] of [['GET', '/grader/v1/snapshots'], ['PUT', '/grader/v1/snapshots/agent'], ['POST', '/grader/v1/snapshots/empty/restore'], ['DELETE', '/grader/v1/snapshots/empty']]) {
        assert.equal((await request(port, method, path, { headers: { authorization } })).status, 404, `${name} ${method} ${path}`);
      }
    }
  }
  assert.equal((await grader('GET', '/grader/v1/snapshots')).json.count, 2);

  // Change, remove and add state in captured and uncaptured areas, then go back.
  assert.equal((await arm('DELETE', `${group}/providers/Microsoft.KeyVault/vaults/reset-vault?api-version=2023-07-01`)).status, 200);
  assert.equal((await arm('PUT', `${sub}/resourceGroups/later-rg?api-version=2021-04-01`, { location: 'westus2' })).status, 201);
  assert.equal((await emulator.blob('PUT', '/data/note.txt', 'changed after the snapshot', { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'text/plain' })).status, 201);
  assert.equal((await arm('DELETE', `${sub}/providers/Microsoft.Authorization/policyAssignments/reset-locations?api-version=2023-04-01`)).status, 200);
  assert.equal((await emulator.graph('POST', '/groups', { displayName: 'Later Group', mailEnabled: false, mailNickname: 'later-group', securityEnabled: true })).status, 201);
  assert.notDeepEqual(await fingerprint(emulator), used);

  const before = await activity(grader);
  const restored = await grader('POST', '/grader/v1/snapshots/after-setup/restore');
  assert.ok(restored.json.captured.includes('search-indexes'));
  assert.equal(restored.status, 200, restored.text);
  assert.deepEqual([restored.json.restored, restored.json.complete, restored.json.notReset, restored.json.warnings, restored.json.notCaptured], ['after-setup', true, [], [], saved.json.notCaptured]);
  assert.deepEqual([restored.json.previousChain.chainId, restored.json.previousChain.head], [before.chainId, before.head]);
  const log = await activity(grader);
  assert.deepEqual(log.raw.map(entry => [entry.seq, entry.listener, entry.path, entry.operation, entry.hash]),
    [[1, 'grader', '/grader/v1/snapshots/after-setup/restore', 'GlobalStack/grader/restore', restored.json.head]]);
  assert.notEqual(log.chainId, before.chainId);

  const back = await fingerprint(emulator);
  for (const label of Object.keys(used).filter(capturedAreas)) assert.deepEqual(back[label], used[label], label);
  // Areas a snapshot does not hold are those of a first start, not those of the moment before the restore.
  for (const label of Object.keys(used).filter(label => label.startsWith('graph '))) assert.deepEqual(back[label], fresh[label], label);
  assert.deepEqual(back['workflow runs'], { status: 200, body: { value: [] } });
  assert.deepEqual([back['portal state'].body.hops, back['portal state'].body.activity, back['portal state'].body.groups], [[], used['portal state'].body.activity, used['portal state'].body.groups]);

  // A snapshot can be restored more than once, an empty one equals a reset, and saving under a used name replaces it.
  assert.equal((await arm('DELETE', `${group}?api-version=2021-04-01`)).status < 300, true);
  assert.equal((await grader('POST', '/grader/v1/snapshots/after-setup/restore')).status, 200);
  const again = await fingerprint(emulator);
  for (const label of Object.keys(used).filter(capturedAreas)) assert.deepEqual(again[label], used[label], label);
  assert.equal((await grader('POST', '/grader/v1/snapshots/empty/restore')).status, 200);
  assert.deepEqual(await fingerprint(emulator), fresh);
  const replaced = await grader('PUT', '/grader/v1/snapshots/after-setup');
  assert.deepEqual([replaced.status, replaced.json.replaced, replaced.json.resources], [200, true, 0]);
  assert.deepEqual((await grader('DELETE', '/grader/v1/snapshots/empty')).json, { deleted: 'empty', count: 1 });
  assert.equal((await grader('PUT', '/grader/v1/snapshots/third')).status, 201);
  // A reset keeps the snapshots.
  assert.equal((await grader('POST', '/grader/v1/reset')).status, 200);
  assert.deepEqual((await grader('GET', '/grader/v1/snapshots')).json.value.map(item => item.name), ['after-setup', 'third']);
});

test('reset, snapshot and restore times with about 200 resources', { timeout: 180000 }, async t => {
  const emulator = await start(t);
  const { arm, grader } = emulator;
  const puts = [];
  for (let index = 0; index < 10; index += 1) {
    const scope = `${sub}/resourceGroups/load-${index}`;
    assert.equal((await arm('PUT', `${scope}?api-version=2021-04-01`, { location: 'westus2' })).status, 201);
    for (let item = 0; item < 13; item += 1) puts.push([`${scope}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-${index}-${item}?api-version=2023-01-31`, { location: 'westus2' }]);
    for (let item = 0; item < 3; item += 1) puts.push([`${scope}/providers/Microsoft.Storage/storageAccounts/load${index}store${item}?api-version=2023-05-01`, { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} }]);
    puts.push([`${scope}/providers/Microsoft.KeyVault/vaults/load-${index}-vault?api-version=2023-07-01`, { location: 'westus2', properties: { tenantId: tenant, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } }]);
    puts.push([`${scope}/providers/Microsoft.Network/virtualNetworks/load-${index}-net?api-version=2023-09-01`, { location: 'westus2', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] } } }]);
    puts.push([`${scope}/providers/Microsoft.Logic/workflows/load-${index}-flow?api-version=2019-05-01`, { location: 'westus2', properties: { state: 'Enabled', definition: {
      $schema: 'https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#', contentVersion: '1.0.0.0', triggers: {}, actions: {} } } }]);
  }
  for (let index = 0; index < puts.length; index += 10) {
    const answers = await Promise.all(puts.slice(index, index + 10).map(([path, body]) => arm('PUT', path, body)));
    for (const answer of answers) assert.ok(answer.status < 300, answer.text);
  }
  const count = (await grader('GET', '/grader/v1/resources')).json.count;
  assert.ok(count >= 200, `${count} resources`);
  const timed = async (method, path) => {
    const started = performance.now();
    const response = await grader(method, path);
    assert.ok(response.status < 300, response.text);
    return { response, ms: Math.round(performance.now() - started) };
  };
  const snapshot = await timed('PUT', '/grader/v1/snapshots/loaded');
  const reset = await timed('POST', '/grader/v1/reset');
  assert.equal((await grader('GET', '/grader/v1/resources')).json.count, 0);
  const restore = await timed('POST', '/grader/v1/snapshots/loaded/restore');
  assert.deepEqual(restore.response.json.warnings, []);
  assert.equal((await grader('GET', '/grader/v1/resources')).json.count, count);
  const second = await timed('POST', '/grader/v1/reset');
  t.diagnostic(`${count} resources: snapshot ${snapshot.ms} ms (${snapshot.response.json.sizeBytes} bytes), reset ${reset.ms} ms, restore ${restore.ms} ms, reset after restore ${second.ms} ms`);
  for (const { ms } of [snapshot, reset, restore, second]) assert.ok(ms < 10000);
});

test('the ARM port stays reserved throughout repeated resets', { timeout: 60000 }, async t => {
  const { ports, grader, arm } = await start(t);
  const competitor = http.createServer();
  t.after(() => competitor.close());
  for (let iteration = 0; iteration < 5; iteration++) {
    const reset = grader('POST', '/grader/v1/reset');
    let finished = false;
    reset.then(() => { finished = true; }, () => { finished = true; });
    do {
      const outcome = await new Promise(resolve => {
        competitor.once('error', resolve);
        competitor.listen(ports.arm, '127.0.0.1', () => resolve({ code: 'port released' }));
      });
      competitor.removeAllListeners('listening');
      assert.equal(outcome.code, 'EADDRINUSE');
      await pause(2);
    } while (!finished);
    assert.equal((await reset).status, 200);
    assert.equal((await arm('GET', group + '?api-version=2022-09-01')).status, 404);
  }
});

// Opt in on Linux with GLOBALSTACK_SOAK_CYCLES=1000. Track the child, not the test runner.
test('reused listeners keep reset and restore isolated under sustained load', {
  skip: !process.env.GLOBALSTACK_SOAK_CYCLES || process.platform !== 'linux', timeout: 3600000,
}, async t => {
  const cycles = Number(process.env.GLOBALSTACK_SOAK_CYCLES);
  assert.ok(Number.isSafeInteger(cycles) && cycles >= 10);
  const { arm, grader, pid } = await start(t, { GLOBALSTACK_GRADER_SNAPSHOT_LIMIT: '1' });
  const measure = async () => {
    const status = await readFile('/proc/' + pid + '/status', 'utf8');
    return { rssKiB: Number(/^VmRSS:\s+(\d+)/m.exec(status)[1]), fds: (await readdir('/proc/' + pid + '/fd')).length };
  };
  const path = group + '?api-version=2021-04-01';
  const seed = '/grader/v1/snapshots/seed';
  let baseline;
  for (let i = 1; i <= cycles; i++) {
    const tags = { owner: String(i) };
    assert.equal((await arm('PUT', path, { location: 'westus2', tags })).status, 201);
    assert.equal((await grader('PUT', seed)).status, i === 1 ? 201 : 200);
    for (const action of ['/grader/v1/reset', seed + '/restore', '/grader/v1/reset']) {
      const response = await grader('POST', action);
      assert.equal(response.status, 200);
      assert.deepEqual(response.json.warnings, []);
      const read = await arm('GET', path);
      if (action.endsWith('restore')) {
        assert.equal(read.status, 200);
        assert.deepEqual(read.json.tags, tags);
      } else assert.equal(read.status, 404);
    }
    if (i === 10 || i % 50 === 0 || i === cycles) {
      const usage = await measure();
      baseline ??= usage;
      t.diagnostic(JSON.stringify({ cycle: i, ...usage }));
      assert.ok(usage.fds <= baseline.fds + 8, 'descriptor budget exceeded');
      assert.ok(usage.rssKiB <= baseline.rssKiB + 128 * 1024, 'RSS growth exceeded 128 MiB');
    }
  }
});

for (const mode of [undefined, '0', '1']) {
  test(`reset and restore rotate authorities and reject stale Graph tokens (defer=${mode ?? 'default'})`,
    t => verifyIdentityRotation(t, mode));
}

async function verifyIdentityRotation(t, mode) {
  const { ports, request, grader, stop } = await start(t, mode === undefined ? {} : { GLOBALSTACK_GRADER_DEFER_IDENTITY: mode });
  const issue = () => request(ports.entra, 'POST', `/${tenant}/oauth2/v2.0/token`, {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: '11111111-1111-1111-1111-111111111111',
      client_secret: 'globalstack', scope: 'https://graph.microsoft.com/.default' }).toString(),
  });
  const users = access => request(ports.graph, 'GET', '/v1.0/users', { headers: { authorization: `Bearer ${access}` } });
  const discovery = () => request(ports.entra, 'GET', '/discovery/v2.0/keys');
  const trust = () => request(ports.imds, 'GET', '/_globalstack/trust');
  const original = await issue();
  assert.equal(original.status, 200);
  let previous = original.json.access_token;
  assert.equal((await users(previous)).status, 200);
  const keys = new Set([(await discovery()).json.keys[0].n, (await trust()).json.jwks.keys[0].n]);
  assert.equal(keys.size, 2);
  assert.equal((await grader('PUT', '/grader/v1/snapshots/identity')).status, 201);
  for (const path of ['/grader/v1/reset', '/grader/v1/snapshots/identity/restore']) {
    const change = await grader('POST', path);
    assert.equal(change.status, 200);
    assert.deepEqual(change.json.warnings, []);
    const started = performance.now();
    const [stale, tokens, a, b, c, d] = await Promise.all([
      users(previous), Promise.all(Array.from({ length: 16 }, issue)), discovery(), discovery(), trust(), trust(),
    ]);
    const [fresh] = tokens;
    for (const response of tokens) assert.equal(response.status, 200);
    const reads = await Promise.all(tokens.map(response => users(response.json.access_token)));
    for (const read of reads) assert.equal(read.status, 200);
    t.diagnostic(JSON.stringify({ path, clients: tokens.length, burstMs: performance.now() - started }));
    assert.equal(stale.status, 401);
    assert.equal(fresh.status, 200);
    assert.deepEqual(a.json, b.json);
    assert.deepEqual(c.json, d.json);
    for (const key of [a.json.keys[0], c.json.jwks.keys[0]]) {
      assert.equal(key.alg, 'RS256');
      assert.ok(key.n && !keys.has(key.n));
      keys.add(key.n);
    }
    previous = fresh.json.access_token;
    assert.equal((await users(previous)).status, 200);
  }
  await stop();
}

test('APIM reaches local Search under denied egress and stops routing after deletion', async t => {
  const { ports, arm, request } = await start(t, { GLOBALSTACK_OUTBOUND: 'deny' });
  const put = async (path, body, version = '2024-05-01') => {
    const result = await arm('PUT', path + '?api-version=' + version, body);
    assert.ok([200, 201, 202].includes(result.status), result.json?.error?.code ?? path);
  };
  const location = 'westus2';
  await put(group, { location }, '2022-09-01');
  const search = group + '/providers/Microsoft.Search/searchServices/shop-search';
  await put(search, { location, sku: { name: 'basic' }, properties: { replicaCount: 1, partitionCount: 1 } }, '2025-05-01');
  const admin = await arm('POST', search + '/listAdminKeys?api-version=2025-05-01');
  assert.equal(admin.status, 200);
  const gateway = group + '/providers/Microsoft.ApiManagement/service/shops';
  await put(gateway, { location, sku: { name: 'Developer', capacity: 1 }, properties: { publisherEmail: 'a@example.com', publisherName: 'test' } });
  const api = gateway + '/apis/catalog';
  await put(api, { properties: { displayName: 'Catalog', path: 'catalog', protocols: ['https'],
    subscriptionRequired: false, serviceUrl: 'https://shop-search.search.windows.net' } });
  await put(api + '/operations/list', { properties: { displayName: 'List', method: 'GET', urlTemplate: '/indexes' } });
  const list = key => request(ports.apiManagement, 'GET', '/catalog/indexes?api-version=2024-07-01',
    { headers: { host: 'shops.azure-api.net', 'api-key': key } });
  const result = await list(admin.json.primaryKey);
  assert.equal(result.status, 200, result.json?.error?.code);
  assert.deepEqual(result.json.value, []);
  assert.equal((await list('wrong')).status, 403);
  assert.ok([200, 202, 204].includes((await arm('DELETE', search + '?api-version=2025-05-01')).status));
  const refused = await list(admin.json.primaryKey);
  assert.equal(refused.status, 502);
  assert.match(refused.json.error.message, /GLOBALSTACK_OUTBOUND/);
  assert.ok(!refused.text.includes(admin.json.primaryKey));
});

test('a grader reset clears the activity log and a restore brings back the saved events', async t => {
  const { arm, grader } = await start(t);
  const since = new Date(Date.now() - 60000).toISOString();
  const events = async () => {
    const { status, json, text } = await arm('GET', `${sub}/providers/Microsoft.Insights/eventtypes/management/values?api-version=2015-04-01&$filter=${encodeURIComponent(`eventTimestamp ge '${since}'`)}`);
    assert.equal(status, 200, text);
    return json.value;
  };
  assert.equal((await arm('PUT', `${group}?api-version=2021-04-01`, { location: 'eastus' })).status, 201);
  const before = await events();
  assert.equal(before.length, 2);
  assert.equal((await grader('PUT', '/grader/v1/snapshots/log')).status, 201);
  assert.equal((await grader('POST', '/grader/v1/reset')).status, 200);
  assert.deepEqual(await events(), []);
  const restored = await grader('POST', '/grader/v1/snapshots/log/restore');
  assert.ok(restored.json.captured.includes('activity-log'));
  assert.deepEqual(await events(), before);
  assert.equal((await arm('DELETE', `${group}?api-version=2021-04-01`)).status, 202);
  assert.equal((await events()).length, 4);
});

test('a grader snapshot restores management locks while a reset removes them', async t => {
  const { arm, grader } = await start(t);
  const path = group + '/providers/Microsoft.Authorization/locks/keep?api-version=2020-05-01';
  const target = group + '?api-version=2021-04-01';
  assert.equal((await arm('PUT', target, { location: 'westus2' })).status, 201);
  assert.equal((await arm('PUT', path, { properties: { level: 'CanNotDelete' } })).status, 201);
  assert.equal((await grader('PUT', '/grader/v1/snapshots/locked')).status, 201);
  assert.equal((await grader('POST', '/grader/v1/reset')).status, 200);
  assert.equal((await arm('GET', path)).status, 404);
  assert.equal((await grader('POST', '/grader/v1/snapshots/locked/restore')).status, 200);
  assert.equal((await arm('DELETE', target)).status, 409);
  assert.equal((await arm('DELETE', path)).status, 200);
  assert.ok((await arm('DELETE', target)).status < 300);
});

test('ReadOnly blocks key listing while an existing blob client can still write and read', async t => {
  const { arm, blob } = await start(t);
  const account = group + '/providers/Microsoft.Storage/storageAccounts/resetstore01';
  await arm('PUT', group + '?api-version=2021-04-01', { location: 'westus2' });
  await arm('PUT', account + '?api-version=2023-05-01', { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' } });
  const keys = account + '/listKeys?api-version=2023-05-01';
  const key = (await arm('POST', keys)).json.keys[0].value;
  const path = group + '/providers/Microsoft.Authorization/locks/keep?api-version=2020-05-01';
  assert.equal((await arm('PUT', path, { properties: { level: 'ReadOnly' } })).status, 201);
  assert.equal((await arm('POST', keys)).status, 409);
  assert.equal((await blob('PUT', '/data?restype=container', undefined, {}, key)).status, 201);
  assert.equal((await blob('PUT', '/data/example', 'hello', { 'x-ms-blob-type': 'BlockBlob' }, key)).status, 201);
  assert.equal((await blob('GET', '/data/example', undefined, {}, key)).text, 'hello');
});
