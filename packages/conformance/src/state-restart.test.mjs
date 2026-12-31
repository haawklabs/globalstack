import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import http, { createServer } from 'node:http';
import { once } from 'node:events';
import { chmod, mkdtemp, open, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createStateDirectory } from '../../core/src/state-directory.mjs';
import { parseState } from '../../core/src/state-format.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { createDataPlaneContents } from '../../azure-data-plane/src/data-plane-contents.mjs';
import { decodeContents, encodeContents } from '../../core/src/state-codec.mjs';
import { main, startEnvironment } from '../../../apps/emulator/cli.mjs';

const subscriptionId = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${subscriptionId}/resourceGroups/restart-check`;
const account = `${group}/providers/Microsoft.Storage/storageAccounts/restartcheck01`;
const vault = `${group}/providers/Microsoft.KeyVault/vaults/kv-restart-check01`;
const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));

async function start(t, directory, extra = {}) {
  const child = fork(server, [], { silent: true, env: { PATH: process.env.PATH, HOME: process.env.HOME, GLOBALSTACK_STATE_DIR: directory,
    ...startEnvironment({ 'random-ports': true }, {}), GLOBALSTACK_IOTHUB_MQTT_PORT: 'off', ...extra } });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  child.stdout.resume();
  const exited = once(child, 'exit');
  const stop = async (signal = 'SIGTERM') => {
    if (child.exitCode === null && !child.signalCode) child.kill(signal);
    return (await exited)[0];
  };
  t.after(() => stop('SIGKILL'));
  const ready = await Promise.race([once(child, 'message').then(([message]) => message),
    exited.then(([code]) => ({ type: 'exit', code, stderr }))]);
  if (ready.type !== 'ready') return { exit: ready, stderr: () => stderr };
  const call = async (method, path, body, version) => {
    const response = await fetch(`http://127.0.0.1:${ready.ports.arm}${path}?api-version=${version}`, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  return { call, stop, ports: ready.ports, stderr: () => stderr };
}

async function seed(call) {
  assert.ok((await call('PUT', group, { location: 'eastus' }, '2022-09-01')).status < 300);
  assert.ok((await call('PUT', account, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } }, '2023-05-01')).status < 300);
  for (let round = 0; round < 10; round += 1) {
    if ((await call('GET', account, undefined, '2023-05-01')).body?.properties?.provisioningState === 'Succeeded') break;
  }
  const container = await call('PUT', `${account}/blobServices/default/containers/data`, { properties: {} }, '2023-05-01');
  assert.ok(container.status < 300, JSON.stringify(container));
  assert.ok((await call('PUT', vault, { location: 'eastus', properties: { tenantId: subscriptionId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } }, '2023-07-01')).status < 300);
}
const snapshot = async call => {
  const ids = [];
  for (const [path, version] of [[group, '2022-09-01'], [account, '2023-05-01'], [`${account}/blobServices/default/containers/data`, '2023-05-01'], [vault, '2023-07-01']]) {
    let result;
    for (let round = 0; round < 6; round += 1) result = await call('GET', path, undefined, version);
    ids.push({ status: result.status, id: result.body?.id, state: result.body?.properties?.provisioningState ?? null });
  }
  return ids;
};
// node:http keeps the Host header as given, which fetch does not allow.
const vaultStatus = (portsByName, name) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: portsByName.keyVault, path: '/secrets?api-version=7.4',
    headers: { host: `${name}.vault.azure.net`, authorization: 'Bearer globalstack-local-token' } }, response => {
    response.resume();
    response.on('end', () => resolve(response.statusCode));
  }).on('error', reject);
});

test('an emulator restarted on the same state directory has the same resources and data-plane registrations', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-state-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = await start(t, directory, { GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS: '0' });
  await seed(first.call);
  const before = await snapshot(first.call);
  assert.equal(await vaultStatus(first.ports, 'kv-restart-check01'), 200);
  assert.equal(await first.stop(), 0, first.stderr());

  const document = parseState(await readFile(join(directory, 'state.json'), 'utf8'));
  assert.equal(document.version, 1);
  assert.ok(document.resources.some(entry => entry.key === vault.toLowerCase()));
  assert.equal((await stat(join(directory, 'state.json'))).mode & 0o077, 0);

  const second = await start(t, directory, { GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS: '0' });
  assert.deepEqual(await snapshot(second.call), before);
  assert.equal(await vaultStatus(second.ports, 'kv-restart-check01'), 200);
  assert.equal(await vaultStatus(second.ports, 'kv-never-existed01'), 404);
  await second.stop();
});

test('a process killed after an interval save leaves a state file the next start loads', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-state-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = await start(t, directory, { GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS: '0.2' });
  await seed(first.call);
  const file = join(directory, 'state.json');
  let saved = false;
  for (let attempt = 0; attempt < 100 && !saved; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 100));
    saved = await readFile(file, 'utf8').then(text => parseState(text).resources.some(entry => entry.key === vault.toLowerCase()), () => false);
  }
  assert.ok(saved, 'no interval save was written');
  await first.stop('SIGKILL');
  const second = await start(t, directory);
  assert.equal((await second.call('GET', vault, undefined, '2023-07-01')).status, 200);
  await second.stop();
});

test('a state file from a newer format stops the start with a message and is left untouched', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-state-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const text = JSON.stringify({ format: 'globalstack-state', version: 99, resources: [] });
  await writeFile(join(directory, 'state.json'), text);
  const started = await start(t, directory);
  assert.equal(started.exit?.type, 'exit');
  assert.equal(started.exit.code, 1);
  assert.match(started.exit.stderr, /Could not load .*state\.json: The state file uses format version 99; this GlobalStack reads up to version 1/);
  assert.equal(await readFile(join(directory, 'state.json'), 'utf8'), text);
});

test('a state file with a malformed resource stops the start with a message and is left untouched', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-state-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const text = JSON.stringify({ format: 'globalstack-state', version: 1, resources: [{ key: account.toLowerCase(), value: { id: account, name: 'restartcheck01', type: 7, properties: {} } }] });
  await writeFile(join(directory, 'state.json'), text);
  const started = await start(t, directory);
  assert.equal(started.exit?.code, 1);
  assert.match(started.exit.stderr, /Could not load .*state\.json: The state file section 'resources' has an invalid entry '.*restartcheck01'/);
  assert.equal(await readFile(join(directory, 'state.json'), 'utf8'), text);
});

test('saving writes only when something changed and never leaves a temporary file', async t => {
  const directory = join(await mkdtemp(join(tmpdir(), 'gs-state-')), 'nested');
  t.after(() => rm(join(directory, '..'), { recursive: true, force: true }));
  const store = new ResourceStore();
  const state = createStateDirectory({ store, directory });
  assert.equal(await state.load(), null);
  assert.equal(await state.save(), true);
  assert.equal(await state.save(), false);
  store.putResourceGroup(subscriptionId, 'one', { location: 'eastus' });
  assert.deepEqual(await Promise.all([state.save(), state.save()]), [true, false]);
  const { readdir } = await import('node:fs/promises');
  assert.deepEqual(await readdir(directory), ['state.json']);
  const reloaded = new ResourceStore();
  const again = createStateDirectory({ store: reloaded, directory });
  assert.equal((await again.load()).version, 1);
  assert.equal(reloaded.resourceGroups.size, 1);
  assert.equal(await again.save(), false);
});

async function cli(argv) {
  let stdout = '', stderr = '';
  const code = await main(argv, { stdout: { write: text => { stdout += text; } }, stderr: { write: text => { stderr += text; } } });
  return { code, stdout, stderr };
}

test('state exported from one instance imports into another, and reset empties it', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-state-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'export.json');
  const source = await start(t, join(directory, 'unused-a'), { GLOBALSTACK_STATE_DIR: '' });
  const target = await start(t, join(directory, 'unused-b'), { GLOBALSTACK_STATE_DIR: '' });
  const endpoint = instance => ['--endpoint', `http://127.0.0.1:${instance.ports.arm}`];
  await seed(source.call);
  const before = await snapshot(source.call);
  assert.ok((await target.call('PUT', `/subscriptions/${subscriptionId}/resourceGroups/replaced`, { location: 'eastus' }, '2022-09-01')).status < 300);

  await writeFile(file, 'old');
  await chmod(file, 0o644);
  const exported = await cli(['state', 'export', file, ...endpoint(source)]);
  assert.equal(exported.code, 0, exported.stderr);
  assert.match(exported.stdout, /^Exported 1 resource groups and \d+ resources to /);
  const handle = await open(file, 'r');
  let prior;
  try {
    prior = await handle.readFile('utf8');
    assert.equal(parseState(prior).version, 1);
    if (process.platform !== 'win32') assert.equal((await handle.stat()).mode & 0o077, 0);
  } finally {
    await handle.close();
  }
  if (process.platform !== 'win32') {
    const linked = join(directory, 'link.json');
    const sentinel = join(directory, 'sentinel.txt');
    await writeFile(sentinel, 'unchanged', { flag: 'wx' });
    await symlink(sentinel, linked);
    assert.equal((await cli(['state', 'export', linked, ...endpoint(source)])).code, 1);
    assert.equal(await readlink(linked), sentinel);
    assert.equal(await readFile(sentinel, 'utf8'), 'unchanged');
  }
  const toStdout = await cli(['state', 'export', '-', ...endpoint(source)]);
  assert.equal(parseState(toStdout.stdout).format, 'globalstack-state');

  assert.equal(await vaultStatus(target.ports, 'kv-restart-check01'), 404);
  const imported = await cli(['state', 'import', file, ...endpoint(target)]);
  assert.equal(imported.code, 0, imported.stderr);
  assert.match(imported.stdout, /^Imported 1 resource groups and \d+ resources from /);
  assert.deepEqual(await snapshot(target.call), before);
  assert.equal((await target.call('GET', `/subscriptions/${subscriptionId}/resourceGroups/replaced`, undefined, '2022-09-01')).status, 404);
  assert.equal(await vaultStatus(target.ports, 'kv-restart-check01'), 200);

  await writeFile(join(directory, 'newer.json'), JSON.stringify({ format: 'globalstack-state', version: 99 }));
  const refused = await cli(['state', 'import', join(directory, 'newer.json'), ...endpoint(target)]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /^State import failed: The state file uses format version 99/);
  assert.equal((await target.call('GET', vault, undefined, '2023-07-01')).status, 200);
  assert.equal((await cli(['state', 'import', join(directory, 'missing.json'), ...endpoint(target)])).code, 1);

  let reply = { format: 'something-else' };
  const impostor = createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(reply)); });
  await new Promise(resolve => impostor.listen(0, '127.0.0.1', resolve));
  t.after(() => impostor.close());
  const untouched = join(directory, 'untouched.json');
  const rejected = await cli(['state', 'export', untouched, '--endpoint', `http://127.0.0.1:${impostor.address().port}`]);
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /did not return a state document/);
  await assert.rejects(readFile(untouched), { code: 'ENOENT' });

  reply = { format: 'globalstack-state', version: 1 };
  const preserved = join(directory, 'preserved.json');
  await writeFile(preserved, prior, { flag: 'wx', mode: 0o600 });
  const partial = await cli(['state', 'export', preserved, '--endpoint', `http://127.0.0.1:${impostor.address().port}`]);
  assert.equal(partial.code, 1);
  assert.match(partial.stderr, /Missing resource groups or resources/);
  assert.equal(await readFile(preserved, 'utf8'), prior);

  const reset = await cli(['state', 'reset', ...endpoint(target)]);
  assert.equal(reset.code, 0, reset.stderr);
  assert.equal((await target.call('GET', group, undefined, '2022-09-01')).status, 404);
  assert.equal(await vaultStatus(target.ports, 'kv-restart-check01'), 404);
  assert.equal((await source.call('GET', vault, undefined, '2023-07-01')).status, 200);

  const state = `http://127.0.0.1:${source.ports.arm}/_globalstack/state`;
  assert.equal((await fetch(state)).status, 401);
  assert.equal((await fetch(state, { headers: { authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(state, { method: 'POST', headers: { authorization: 'Bearer globalstack-local-token' } })).status, 405);
  assert.equal((await fetch(state, { method: 'PUT', headers: { authorization: 'Bearer globalstack-local-token' }, body: '{nope' })).status, 400);
});

test('the state command rejects a missing action, a missing file and an extra file', async () => {
  for (const argv of [['state'], ['state', 'export'], ['state', 'import'], ['state', 'reset', 'file.json'], ['state', 'export', 'a', 'b'], ['state', 'wipe']]) {
    const result = await cli(argv);
    assert.equal(result.code, 2, argv.join(' '));
    assert.match(result.stderr, /globalstack state/);
  }
  assert.equal((await cli(['state', '--help'])).code, 0);
});

test('a state directory that cannot be written stops the start with a message', { timeout: 30000, skip: process.getuid?.() === 0 }, async t => {
  const parent = await mkdtemp(join(tmpdir(), 'gs-state-'));
  t.after(async () => { await chmod(parent, 0o700); await rm(parent, { recursive: true, force: true }); });
  await chmod(parent, 0o500);
  const started = await start(t, join(parent, 'state'));
  assert.equal(started.exit?.code, 1);
  assert.match(started.exit.stderr, /^The state directory .* is not writable \(EACCES\)\. Give the user that runs GlobalStack write access to it, or unset GLOBALSTACK_STATE_DIR\./m);
});

const secretValue = (portsByName, name, secret) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: portsByName.keyVault, path: `/secrets/${secret}?api-version=7.4`,
    headers: { host: `${name}.vault.azure.net`, authorization: 'Bearer globalstack-local-token' } }, response => {
    let text = '';
    response.on('data', chunk => { text += chunk; });
    response.on('end', () => resolve({ status: response.statusCode, body: text ? JSON.parse(text) : null }));
  }).on('error', reject);
});
const putSecret = (portsByName, name, secret, value) => new Promise((resolve, reject) => {
  const request = http.request({ method: 'PUT', host: '127.0.0.1', port: portsByName.keyVault, path: `/secrets/${secret}?api-version=7.4`,
    headers: { host: `${name}.vault.azure.net`, authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' } }, response => {
    response.resume();
    response.on('end', () => resolve(response.statusCode));
  });
  request.on('error', reject);
  request.end(JSON.stringify({ value }));
});

test('a secret written through the data plane survives a restart and travels with an export', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-state-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = await start(t, join(directory, 'state'), { GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS: '0' });
  await seed(first.call);
  assert.equal(await putSecret(first.ports, 'kv-restart-check01', 'db-password', 'kept-across-restart'), 200);
  const original = await secretValue(first.ports, 'kv-restart-check01', 'db-password');
  const file = join(directory, 'export.json');
  assert.equal((await cli(['state', 'export', file, '--endpoint', `http://127.0.0.1:${first.ports.arm}`])).code, 0);
  assert.equal(await first.stop(), 0, first.stderr());

  const second = await start(t, join(directory, 'state'));
  assert.deepEqual(await secretValue(second.ports, 'kv-restart-check01', 'db-password'), original);

  const other = await start(t, join(directory, 'unused'), { GLOBALSTACK_STATE_DIR: '' });
  assert.equal((await cli(['state', 'import', file, '--endpoint', `http://127.0.0.1:${other.ports.arm}`])).code, 0);
  assert.deepEqual(await secretValue(other.ports, 'kv-restart-check01', 'db-password'), original);
  assert.equal((await cli(['state', 'reset', '--endpoint', `http://127.0.0.1:${other.ports.arm}`])).code, 0);
  assert.equal((await secretValue(other.ports, 'kv-restart-check01', 'db-password')).status, 404);
});

test('a key with and one without an RSA pair keep their identity across a restart, an export and an import', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-state-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keys = (instance, name = '') => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: instance.ports.keyVault, path: `/keys${name}?api-version=7.4`,
      headers: { host: 'kv-restart-check01.vault.azure.net', authorization: 'Bearer globalstack-local-token' } }, response => {
      let text = '';
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve(JSON.parse(text)));
    }).on('error', reject);
  });
  const first = await start(t, join(directory, 'state'), { GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS: '0' });
  await seed(first.call);
  for (const name of ['used', 'pending']) assert.ok((await first.call('PUT', `${vault}/keys/${name}`, { properties: { kty: 'RSA', keySize: 2048 } }, '2023-07-01')).status < 300);
  const used = await keys(first, '/used'), listed = await keys(first);
  assert.deepEqual(listed.value.map(item => Boolean(item.key.n)), [true, false]);
  const file = join(directory, 'export.json');
  assert.equal((await cli(['state', 'export', file, '--endpoint', `http://127.0.0.1:${first.ports.arm}`])).code, 0);
  assert.equal(await first.stop(), 0, first.stderr());

  const second = await start(t, join(directory, 'state'));
  assert.deepEqual(await keys(second), listed);
  assert.deepEqual(await keys(second, '/used'), used);
  const other = await start(t, join(directory, 'unused'), { GLOBALSTACK_STATE_DIR: '' });
  assert.equal((await cli(['state', 'import', file, '--endpoint', `http://127.0.0.1:${other.ports.arm}`])).code, 0);
  assert.deepEqual(await keys(other), listed);
  const [here, there] = [(await keys(second, '/pending')).key, (await keys(other, '/pending')).key];
  assert.equal(here.kid, there.kid);
  assert.notEqual(here.n, there.n);
});

test('blobs, queue messages, table entities, keys and key-values round-trip through saved contents', async () => {
  const build = () => {
    const runtime = createEmulatorRuntime({});
    runtime.storageRouter.registerStorageAccount({ accountName: 'contents01', accountKey: 'a2V5' });
    runtime.storageRouter.registerContainer({ accountName: 'contents01', containerName: 'data' });
    runtime.storageRouter.registerQueue({ accountName: 'contents01', queueName: 'jobs' });
    runtime.storageRouter.registerTable({ accountName: 'contents01', tableName: 'people' });
    runtime.keyVaultRouter.registerVault({ vaultName: 'kv-contents01' });
    runtime.appConfigurationRouter.registerStore({ storeName: 'config01' });
    return runtime;
  };
  const source = build();
  const bytes = Buffer.from([0, 255, 1, 254, 13, 10]);
  source.storageRouter.serviceWriteBlob({ accountName: 'contents01', containerName: 'data', blobName: 'dir/file.bin', body: bytes });
  source.storageRouter.enqueueMessage({ accountName: 'contents01', queueName: 'jobs', text: 'first job' });
  source.storageRouter.accounts.get('contents01').tables.get('people').entities.set('pk\0rk', { PartitionKey: 'pk', RowKey: 'rk', Age: 41 });
  source.keyVaultRouter.setSecret({ vaultName: 'kv-contents01', secretName: 'token', value: 's3cret', emitHook: false });
  source.keyVaultRouter.createKey({ vaultName: 'kv-contents01', keyName: 'wrap', emitHook: false });
  await source.keyVaultRouter.ensureKeyMaterial(source.keyVaultRouter.vaults.get('kv-contents01').keys.get('wrap'));
  source.appConfigurationRouter.upsertKeyValue({ storeName: 'config01', key: 'feature', label: 'prod', value: 'on' });

  const warnings = [];
  const saved = JSON.parse(JSON.stringify(createDataPlaneContents(source, { onWarning: message => warnings.push(message) }).export()));
  const target = build();
  createDataPlaneContents(target, { onWarning: message => warnings.push(message) }).import({ ...saved, storage: [...saved.storage, { name: 'gone01', contents: {} }] });
  assert.deepEqual(warnings, ['storage gone01 has saved contents but no resource; the contents were skipped.']);

  assert.deepEqual(target.storageRouter.serviceReadBlob({ accountName: 'contents01', containerName: 'data', blobName: 'dir/file.bin' }),
    source.storageRouter.serviceReadBlob({ accountName: 'contents01', containerName: 'data', blobName: 'dir/file.bin' }));
  const [from, to] = [source, target].map(runtime => runtime.storageRouter.accounts.get('contents01'));
  assert.deepEqual(to.queues, from.queues);
  assert.deepEqual(to.tables, from.tables);
  assert.equal(typeof to.versionClock, 'bigint');
  const [fromVault, toVault] = [source, target].map(runtime => runtime.keyVaultRouter.vaults.get('kv-contents01'));
  assert.deepEqual(toVault.secrets, fromVault.secrets);
  assert.equal(toVault.keys.get('wrap').kid, fromVault.keys.get('wrap').kid);
  assert.ok(toVault.keys.get('wrap').privateKey.equals(fromVault.keys.get('wrap').privateKey));
  assert.deepEqual(target.appConfigurationRouter.stores.get('config01').keyValues, source.appConfigurationRouter.stores.get('config01').keyValues);
});

test('the contents codec keeps types and refuses values it cannot save', () => {
  const value = { map: new Map([['a', new Map([[1, Buffer.from('x')]])]]), set: new Set([1n]), when: new Date(0), none: null, tags: { $map: 1, plain: null }, odd: JSON.parse('{"__proto__":"x"}'), nan: NaN, list: [undefined, 1] };
  assert.deepEqual(decodeContents(JSON.parse(JSON.stringify(encodeContents(value)))), value);
  assert.throws(() => encodeContents({ run: () => {} }), /Cannot save \$\.run: unsupported value of type Function/);
  assert.throws(() => decodeContents({ $surprise: 1 }), /Unknown tag/);
});

test('partial data-plane hydration stops before autosave and preserves the input', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-incomplete-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = createStateDirectory({ store: new ResourceStore(), directory });
  await state.save();
  const good = await readFile(state.file, 'utf8');
  const dataPlanes = { storage: [{ name: 'missingowner', contents: {} }] };
  const bad = JSON.stringify({ ...JSON.parse(good), dataPlanes });
  await writeFile(state.file, bad);
  const failed = await start(t, directory, { GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS: '0.1' });
  assert.equal(failed.exit?.code, 1);
  assert.match(failed.exit.stderr, /Incomplete data-plane restore/);
  assert.equal(await readFile(state.file, 'utf8'), bad);
  await writeFile(state.file, good);
  const recovered = await start(t, directory);
  await recovered.stop();
});

test('a saved data-plane section that is not a list is reported and skipped', () => {
  const routers = { storageRouter: { accounts: new Map([['shape01', { accountName: 'shape01', containers: new Map() }]]) }, keyVaultRouter: { vaults: new Map() } };
  for (const section of [{ name: 'shape01' }, 7, true, 'ab']) {
    const warnings = [];
    createDataPlaneContents(routers, { onWarning: message => warnings.push(message) }).import({ storage: section, keyVault: [{ name: 'gone01', contents: {} }] });
    assert.deepEqual(warnings, ['storage contents are not a list; the section was skipped.',
      'keyVault gone01 has saved contents but no resource; the contents were skipped.']);
  }
});
