import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startEnvironment } from '../../../apps/emulator/cli.mjs';
import { guardRequests } from '../../../apps/emulator/request-guard.mjs';
import { namedSnapshots } from '../../../apps/emulator/runtime-snapshots.mjs';
import { fixedPorts } from './support/fixed-ports.mjs';

const subscription = '/subscriptions/00000000-0000-0000-0000-000000000000';
const group = `${subscription}/resourceGroups/snap-rg`;
const vault = `${group}/providers/Microsoft.KeyVault/vaults/snap-vault-01`;
const policy = `${subscription}/providers/Microsoft.Authorization/policyDefinitions/snap-policy`;
const token = 'globalstack-local-token';
const file = path => fileURLToPath(new URL(`../../../${path}`, import.meta.url));

async function start(t, extra = {}) {
  const base = { PATH: process.env.PATH, HOME: process.env.HOME };
  const child = fork(file('apps/emulator/server.mjs'), [], { silent: true, env: await fixedPorts({ ...base, ...startEnvironment({ 'random-ports': true }, {}),
    GLOBALSTACK_IOTHUB_MQTT_PORT: 'off', ...extra }) });
  child.stdout.resume();
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null) child.kill('SIGKILL'); await exited; });
  const [ready] = await Promise.race([once(child, 'message'), exited.then(() => { throw new Error(stderr); })]);
  const { ports } = ready;
  const send = (port, method, path, { host, body } = {}) => new Promise((resolve, reject) => {
    const text = body && JSON.stringify(body);
    http.request({ host: '127.0.0.1', port, method, path, agent: false,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(text ? { 'content-length': Buffer.byteLength(text) } : {}), ...(host ? { host } : {}) } }, response => {
      let answer = '';
      response.on('data', chunk => { answer += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: answer ? JSON.parse(answer) : null }));
    }).on('error', reject).end(text);
  });
  const arm = (method, path, version, body) => send(ports.arm, method, `${path}?api-version=${version}`, { body });
  const secret = (method, name, body) => send(ports.keyVault, method, `/secrets/${name}?api-version=7.4`, { host: 'snap-vault-01.vault.azure.net', body });
  const cli = (args, { endpoint = `http://127.0.0.1:${ports.arm}`, env = {} } = {}) => new Promise(resolve => {
    execFile(process.execPath, [file('bin/globalstack.mjs'), 'snapshot', ...args, '--endpoint', endpoint], { env: { ...base, ...env }, timeout: 60000 },
      (error, stdout, errors) => resolve({ code: error?.code ?? 0, stdout, stderr: errors }));
  });
  // A restore starts with new signing keys, so each request gets a token of its own.
  const graph = async (method, path, body) => {
    const { access_token: issued } = await (await fetch(`http://127.0.0.1:${ports.entra}/00000000-0000-0000-0000-000000000000/oauth2/v2.0/token`, { method: 'POST',
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: '11111111-1111-1111-1111-111111111111', client_secret: 'globalstack', scope: 'https://graph.microsoft.com/.default' }) })).json();
    return fetch(`http://127.0.0.1:${ports.graph}/v1.0${path}`, { method, headers: { authorization: `Bearer ${issued}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  };
  return { ports, tls: ready.tls, arm, secret, graph, cli, pid: child.pid, exited, stderr: () => stderr, stop: async () => { child.kill('SIGTERM'); await exited; } };
}

async function seed({ arm, secret }) {
  assert.ok((await arm('PUT', group, '2021-04-01', { location: 'westus2' })).status < 300);
  assert.ok((await arm('PUT', vault, '2023-07-01', { location: 'westus2', properties: { tenantId: '00000000-0000-0000-0000-000000000000', sku: { family: 'A', name: 'standard' }, accessPolicies: [] } })).status < 300);
  for (let round = 0; round < 10; round += 1) if ((await arm('GET', vault, '2023-07-01')).body.properties.provisioningState === 'Succeeded') break;
  assert.equal((await secret('PUT', 'greeting', { value: 'before' })).status, 200);
  assert.equal((await arm('PUT', policy, '2023-04-01', { properties: { policyRule: { if: { field: 'location', equals: 'nowhere' }, then: { effect: 'audit' } } } })).status, 201);
}

test('snapshot restore returns control-plane and data-plane state, more than once and without the grader', { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-snapshot-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const emulator = await start(t, { GLOBALSTACK_STATE_DIR: directory, GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS: '0' });
  const { arm, secret, graph, cli } = emulator;
  await seed(emulator);
  const created = await graph('POST', '/groups', { displayName: 'Snap', mailEnabled: false, mailNickname: 'snap', securityEnabled: true });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const read = async () => [await arm('GET', vault, '2023-07-01'), await arm('GET', policy, '2023-04-01'), await arm('GET', `${subscription}/resources`, '2021-04-01'), await secret('GET', 'greeting')];
  const before = await read();
  assert.equal(before[3].body.value, 'before');

  const saved = await cli(['save', 'seeded']);
  assert.equal(saved.code, 0, saved.stderr);
  assert.match(saved.stdout, /^Saved snapshot seeded with 3 resources\./);
  assert.match((await cli(['list'])).stdout, /^seeded {2}\S+Z {2}3 resources {2}\d+ bytes\n$/);

  for (let round = 0; round < 2; round += 1) {
    assert.equal((await secret('PUT', 'greeting', { value: 'after' })).status, 200);
    assert.equal((await arm('DELETE', policy, '2023-04-01')).status, 200);
    assert.ok((await arm('PUT', `${subscription}/resourceGroups/added-rg`, '2021-04-01', { location: 'eastus' })).status < 300);
    assert.equal((await graph('DELETE', `/groups/${id}`)).status, 204);
    const restored = await cli(['restore', 'seeded']);
    assert.equal(restored.code, 0, restored.stderr);
    assert.equal(restored.stderr, '');
    assert.match(restored.stdout, /^Restored snapshot seeded with 3 resources\. A snapshot does not hold:\n {2}- /);
    assert.deepEqual(await read(), before);
    assert.equal((await graph('GET', `/groups/${id}`)).status, 200, 'a directory object');
    assert.equal((await arm('GET', `${subscription}/resourceGroups/added-rg`, '2021-04-01')).status, 404);
  }
  const onDisk = JSON.parse(await readFile(join(directory, 'state.json'), 'utf8'));
  assert.deepEqual(onDisk.resourceGroups.map(item => item.value.name), ['snap-rg'], 'the state directory follows the restore');

  assert.match((await cli(['save', 'seeded'])).stdout, /^Replaced snapshot seeded/);
  assert.equal((await cli(['delete', 'seeded'])).code, 0);
  assert.equal((await cli(['list'])).stdout, 'No snapshots.\n');
  const missing = await cli(['restore', 'seeded']);
  assert.deepEqual([missing.code, missing.stderr], [2, "Snapshot restore failed: There is no snapshot named 'seeded'.\n"]);
  assert.match((await cli(['save', 'Not_Valid'])).stderr, /A snapshot name is 1 to 63 characters/);
  await emulator.stop();
});

test('snapshot restore answers over HTTPS and refuses a second restore while one runs', { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-snapshot-tls-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const emulator = await start(t, { GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: directory });
  await seed(emulator);
  const secure = { endpoint: `https://localhost:${emulator.tls.port}`, env: { NODE_EXTRA_CA_CERTS: emulator.tls.certificateFile } };
  assert.equal((await emulator.cli(['save', 'one'], secure)).code, 0);
  for (let round = 0; round < 2; round += 1) {
    await emulator.arm('DELETE', policy, '2023-04-01');
    const restored = await emulator.cli(['restore', 'one'], secure);
    assert.equal(restored.code, 0, restored.stderr);
    assert.equal((await emulator.arm('GET', policy, '2023-04-01')).status, 200);
  }
  const path = `http://127.0.0.1:${emulator.ports.arm}/_globalstack/snapshots/one/restore`;
  const both = await Promise.all([0, 1].map(() => fetch(path, { method: 'POST', headers: { authorization: `Bearer ${token}` } }).then(answer => answer.status)));
  assert.deepEqual(both.sort(), [200, 409]);
  assert.equal((await emulator.arm('GET', vault, '2023-07-01')).status, 200);
});

// A directory in the place of the file that a save writes first makes the save fail, whoever runs the test.
async function withStateFile(t, extra) {
  const directory = await mkdtemp(join(tmpdir(), 'gs-snapshot-fail-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const emulator = await start(t, { GLOBALSTACK_STATE_DIR: directory, GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS: '1', ...extra });
  assert.ok((await emulator.arm('PUT', group, '2021-04-01', { location: 'westus2' })).status < 300);
  assert.equal((await emulator.cli(['save', 'one'])).code, 0);
  // The restore writes the file, so that it holds the group.
  assert.equal((await emulator.cli(['restore', 'one'])).code, 0);
  const temporary = join(directory, `state.json.${emulator.pid}.tmp`);
  await mkdir(temporary);
  return { emulator, temporary, groups: async () => JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')).resourceGroups.map(item => item.value.name) };
}

test('a restore that fails leaves the state in use and on disk, and works once the cause is gone', { timeout: 120000 }, async t => {
  const { emulator, temporary, groups } = await withStateFile(t);
  const added = `${subscription}/resourceGroups/added-rg`;
  assert.ok((await emulator.arm('PUT', added, '2021-04-01', { location: 'eastus' })).status < 300);
  const failed = await emulator.cli(['restore', 'one']);
  assert.equal(failed.code, 2);
  assert.match(failed.stderr, /The restore did not finish, and nothing was changed/);
  for (const path of [group, added]) assert.equal((await emulator.arm('GET', path, '2021-04-01')).status, 200, path);
  assert.deepEqual(await groups(), ['snap-rg']);
  await rm(temporary, { recursive: true });
  for (let round = 0; round < 50 && (await groups()).length < 2; round += 1) await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual((await groups()).sort(), ['added-rg', 'snap-rg'], 'the instance saves its state again');
  assert.equal((await emulator.cli(['restore', 'one'])).code, 0);
  assert.equal((await emulator.arm('GET', added, '2021-04-01')).status, 404);
  await emulator.stop();
  assert.deepEqual(await groups(), ['snap-rg']);
});

test('a write that arrives while a restore prepares the new state is refused, not lost', { timeout: 120000 }, async t => {
  const emulator = await start(t);
  await seed(emulator);
  assert.equal((await emulator.cli(['save', 'one'])).code, 0);
  let done = false, refused = 0;
  const restore = fetch(`http://127.0.0.1:${emulator.ports.arm}/_globalstack/snapshots/one/restore`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
    .then(answer => { done = true; return answer.status; });
  const later = [];
  for (let index = 0; !done; index += 1) {
    const path = `${subscription}/resourceGroups/during-${index}`;
    const { status, body } = await emulator.arm('PUT', path, '2021-04-01', { location: 'eastus' }).catch(() => ({}));
    if (status === 503) {
      refused += 1;
      assert.equal(body.error.code, 'RestoreInProgress');
      assert.notEqual((await emulator.arm('GET', group, '2021-04-01').catch(() => ({ status: 200 }))).status, 503, 'a read');
    } else if (refused && status < 300) later.push(path);
  }
  assert.equal(await restore, 200);
  assert.ok(refused > 0);
  for (const path of later) assert.equal((await emulator.arm('GET', path, '2021-04-01')).status, 200, path);
  assert.equal((await emulator.arm('PUT', `${subscription}/resourceGroups/after-rg`, '2021-04-01', { location: 'eastus' })).status, 201);
});

test('while the state is replaced only the snapshot routes themselves take a write', async t => {
  const server = http.createServer((req, res) => res.end());
  guardRequests(server, null, { replacing: () => true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const ask = (method, path) => new Promise((resolve, reject) => http.request({ host: '127.0.0.1', port: server.address().port, method, path }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject).end());
  for (const path of ['one', 'one/restore', 'one?x=1']) assert.equal(await ask('POST', `/_globalstack/snapshots/${path}`), 200, path);
  for (const path of ['../../subscriptions/x', '..\\..\\subscriptions', 'one/restore/../../../../x']) assert.equal(await ask('PUT', `/_globalstack/snapshots/${path}`), 503, path);
  assert.equal(await ask('GET', '/subscriptions'), 200);
});

for (const [name, settings, prepare] of [
  ['with Docker workloads', { GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1', DOCKER_HOST: 'unix:///nonexistent/docker.sock' }, async () => {}],
  ['with a database on a shared server', { GLOBALSTACK_POSTGRES_ENDPOINT: 'postgres://x:x@127.0.0.1:9/x' }, async ({ arm }) => {
    const server = `${group}/providers/Microsoft.DBforPostgreSQL/flexibleServers/snap-pg`;
    assert.ok((await arm('PUT', server, '2024-08-01', { location: 'westus2', sku: { name: 'Standard_B1ms', tier: 'Burstable' },
      properties: { version: '16', administratorLogin: 'pgadmin', administratorLoginPassword: `P1-${'x'.repeat(12)}`, storage: { storageSizeGB: 32 } } })).status < 300);
    for (let round = 0; round < 10; round += 1) if ((await arm('GET', server, '2024-08-01')).body.properties.state === 'Ready') break;
    assert.ok((await arm('PUT', `${server}/databases/app`, '2024-08-01', { properties: { charset: 'UTF8', collation: 'en_US.utf8' } })).status < 300);
  }],
]) test(`${name} a restore that fails ends the process and keeps the state file`, { timeout: 120000 }, async t => {
  const { emulator, groups } = await withStateFile(t, settings);
  await prepare(emulator);
  assert.equal((await emulator.cli(['restore', 'one'])).code, 2);
  assert.deepEqual(await emulator.exited, [70, null]);
  assert.match(emulator.stderr(), /The state could not be replaced: .*Start the emulator again\./);
  assert.deepEqual(await groups(), ['snap-rg']);
});

test('the snapshot route needs the local token, and the local tools are closed with the grader interface on', { timeout: 120000 }, async t => {
  const open = await start(t);
  const path = '/_globalstack/snapshots/one';
  assert.equal((await fetch(`http://127.0.0.1:${open.ports.arm}${path}`, { method: 'PUT' })).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${open.ports.arm}${path}`, { method: 'PUT', headers: { authorization: `Bearer ${token}` } })).status, 201);
  for (const extra of [{}, { GLOBALSTACK_ALLOW_AGENT_ADMIN: '1' }]) {
    const graded = await start(t, { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: 'snapshot-'.padEnd(40, 'x'), ...extra });
    for (const args of [['save', 'one'], ['restore', 'one'], ['delete', 'one'], ['list']]) {
      const refused = await graded.cli(args);
      assert.equal(refused.code, 2);
      assert.match(refused.stderr, /disabled on this instance|Use its snapshots instead/);
    }
    assert.equal((await graded.arm('POST', '/_globalstack/preflight', '1', {})).status, 403);
    assert.equal((await graded.arm('GET', '/_globalstack/policy/report', '1')).status, extra.GLOBALSTACK_ALLOW_AGENT_ADMIN ? 200 : 403);
  }
});

test('named snapshots are bounded in number and in bytes, and a refused one changes nothing', () => {
  let size = 40;
  const saved = namedSnapshots({ limit: 2, maxBytes: 100, capture: () => ({ data: Buffer.alloc(size), resources: 1 }) });
  assert.equal(saved.save('a').replaced, false);
  assert.equal(saved.save('b').sizeBytes, 40);
  assert.equal(saved.save('c').refused.code, 'SnapshotLimitReached');
  size = 61;
  assert.equal(saved.save('b').refused.code, 'SnapshotsTooLarge');
  assert.deepEqual(saved.list().value.map(item => item.sizeBytes), [40, 40]);
  size = 60;
  assert.equal(saved.save('b').replaced, true);
});
