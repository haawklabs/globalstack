import assert from 'node:assert/strict';
import { fork, execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { endpointDefinitions } from '../../apps/emulator/endpoints.mjs';
import { fixedPorts } from '../../packages/conformance/src/support/fixed-ports.mjs';

async function fixture(t, extra = {}) {
  const ports = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
  const child = fork(new URL('../../apps/emulator/server.mjs', import.meta.url), [], { silent: true, env: await fixedPorts({
    PATH: process.env.PATH, ...ports, ...extra, GLOBALSTACK_HOST: '127.0.0.1', GLOBALSTACK_OUTBOUND: 'deny',
  }) });
  child.stdout.resume();
  child.stderr.resume();
  const exit = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await exit;
  });
  const [ready] = await Promise.race([once(child, 'message'), exit]);
  assert.equal(ready?.type, 'ready');
  const host = '127.0.0.1:' + ready.ports.arm;
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/registry';
  const registryId = name => group + '/providers/Microsoft.ContainerRegistry/registries/' + name;
  const id = registryId('gsregistry01');
  const call = (method, path, body, headers) => fetch('http://' + host + path, {
    method, headers, body, redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  async function arm(method, path, data) {
    const result = await call(method, path + '?api-version=2023-07-01', JSON.stringify(data),
      { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' });
    assert.ok(result.ok, 'ARM ' + method + ' returned ' + result.status);
    return result;
  }
  await arm('PUT', group, { location: 'eastus' });
  const createRegistry = (name, adminUserEnabled) => arm('PUT', registryId(name),
    { location: 'eastus', sku: { name: 'Basic' }, properties: { adminUserEnabled } });
  const create = () => createRegistry('gsregistry01', true);
  await create();
  const credentials = async name => (await arm('POST', registryId(name) + '/listCredentials', {})).json();
  const { username, passwords } = await credentials('gsregistry01');
  const password = passwords[0].value;
  const authorization = basic(username, password);
  const send = (method, path, body, headers) => call(method, path, body, { authorization, ...headers });
  return { send, createRegistry, credentials, ports: ready.ports, host, username, password,
    recreate: async () => { await arm('DELETE', id); await create(); } };
}

function basic(username, password) {
  return 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
}

test('registry login requires an enabled admin and credentials are scoped to one registry', { timeout: 30000 }, async t => {
  const { send, createRegistry, credentials, password } = await fixture(t);
  const other = 'gsregistry02';
  const tags = '/v2/' + other + '/smoke/tags/list';
  await createRegistry(other, true);
  const { username, passwords } = await credentials(other);
  const asOther = { authorization: basic(username, passwords[0].value) };
  assert.equal((await send('GET', '/v2/')).status, 200);
  assert.equal((await send('GET', '/v2/', undefined, asOther)).status, 200);
  assert.equal((await send('GET', tags, undefined, asOther)).status, 200);
  assert.equal((await send('GET', tags)).status, 401);
  assert.equal((await send('GET', '/v2/', undefined, { authorization: basic(username, password) })).status, 401);
  await createRegistry(other, false);
  assert.equal((await send('GET', '/v2/', undefined, asOther)).status, 401);
});

test('registry uploads are byte-exact, scoped to the repository and discarded on recreation', async t => {
  const { send, recreate } = await fixture(t);
  const base = '/v2/gsregistry01/team/one/blobs/';
  assert.equal((await send('GET', '/v2/', undefined, { authorization: 'Basic invalid' })).status, 401);
  const start = await send('POST', base + 'uploads/');
  assert.equal(start.status, 202);
  const location = start.headers.get('location');
  const blob = Buffer.from([0, 255, 2, 16]);
  const digest = 'sha256:' + createHash('sha256').update(blob).digest('hex');
  assert.equal((await send('PATCH', location.replace('/one/', '/two/'), blob)).status, 404);
  assert.equal((await send('PATCH', location, blob, { 'content-range': '1-4' })).status, 416);
  assert.equal((await send('PATCH', location, blob)).status, 202);
  assert.equal((await send('PUT', location + '?digest=bad')).status, 400);
  assert.equal((await send('PUT', location + '?digest=' + digest)).status, 201);
  assert.deepEqual(Buffer.from(await (await send('GET', base + digest)).arrayBuffer()), blob);
  assert.equal((await send('GET', base.replace('/one/', '/two/') + digest)).status, 404);
  assert.equal((await send('GET', base.replace('gsregistry01', 'other') + digest)).status, 401);
  await recreate();
  assert.equal((await send('GET', base + digest)).status, 404);
});

test('manifests are stored by tag and digest, and routes outside image transfer are refused', async t => {
  const { send } = await fixture(t);
  const base = '/v2/gsregistry01/team/one/';
  const type = 'application/vnd.oci.image.manifest.v1+json';
  const hash = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const config = Buffer.from('{}');
  const manifest = JSON.stringify({ schemaVersion: 2, mediaType: type, layers: [],
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: hash(config), size: config.length } });
  const put = (body, headers) => send('PUT', base + 'manifests/v1', body, { 'content-type': type, ...headers });
  assert.equal((await put(manifest)).status, 400, 'the config blob is missing');
  const start = await send('POST', base + 'blobs/uploads/');
  assert.equal((await send('PUT', start.headers.get('location') + '?digest=' + hash(config), config)).status, 201);
  assert.equal((await put('{}')).status, 400);
  assert.equal((await put(manifest, { authorization: 'Basic invalid' })).status, 401);
  assert.equal((await send('GET', base + 'manifests/v1')).status, 404);
  const stored = await put(manifest);
  assert.deepEqual([stored.status, stored.headers.get('docker-content-digest')], [201, hash(manifest)]);
  for (const reference of ['v1', hash(manifest)]) {
    const read = await send('GET', base + 'manifests/' + reference);
    assert.deepEqual([read.status, read.headers.get('content-type'), await read.text()], [200, type, manifest]);
    assert.equal((await send('HEAD', base + 'manifests/' + reference)).headers.get('docker-content-digest'), hash(manifest));
  }
  assert.deepEqual(await (await send('GET', base + 'tags/list')).json(), { name: 'team/one', tags: ['v1'] });
  assert.equal((await send('DELETE', base + 'manifests/v1')).status, 405);
  assert.equal((await send('GET', '/v2/gsregistry01/_catalog')).status, 404);
  assert.equal((await send('GET', base + 'manifests/v1')).status, 200);
});

test('Docker pushes and pulls a generated scratch image', {
  skip: process.env.GLOBALSTACK_TEST_DOCKER_REGISTRY !== '1', timeout: 120000,
}, async t => {
  const { host, username, password } = await fixture(t);
  const dir = await mkdtemp(join(tmpdir(), 'gs-registry-'));
  const image = host + '/' + username + '/smoke:' + randomUUID();
  const docker = (...args) => promisify(execFile)('docker', ['--config', dir, ...args], { timeout: 45000 });
  t.after(async () => {
    try {
      const { stdout } = await docker('image', 'ls', '--quiet', '--filter', 'reference=' + image);
      if (stdout.trim()) await docker('image', 'rm', image);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  await writeFile(join(dir, 'config.json'), JSON.stringify({ auths: { [host]: {} } }), { mode: 0o600 });
  await writeFile(join(dir, 'Dockerfile'), 'FROM scratch\nCOPY marker /marker\n');
  await writeFile(join(dir, 'marker'), randomUUID());
  await docker('build', '--network=none', '--provenance=false', '--sbom=false', '-t', image, dir);
  const login = docker('login', '--username', username, '--password-stdin', host);
  login.child.stdin.end(password + '\n');
  await login;
  const inspect = async () => (await docker('image', 'inspect', '--format', '{{.Id}}', image)).stdout;
  const original = await inspect();
  await docker('push', image);
  await docker('image', 'rm', image);
  await docker('pull', image);
  assert.equal(await inspect(), original);
});

test('a snapshot restores committed registry bytes without reviving unfinished uploads', async t => {
  const token = randomUUID();
  const { send, ports, recreate } = await fixture(t, { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token });
  const grader = (method, suffix) => fetch(`http://127.0.0.1:${ports.grader}/grader/v1/snapshots/image${suffix}`,
    { method, headers: { authorization: 'Bearer ' + token } });
  const base = '/v2/gsregistry01/team/one/blobs/';
  const begin = async () => (await send('POST', base + 'uploads/')).headers.get('location');
  const bytes = Buffer.from('layer');
  const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  assert.equal((await send('PUT', await begin() + '?digest=' + digest, bytes)).status, 201);
  const pending = await begin();
  assert.equal((await grader('PUT', '')).status, 201);
  await recreate();
  assert.equal((await send('GET', base + digest)).status, 404);
  assert.equal((await grader('POST', '/restore')).status, 200);
  assert.deepEqual(Buffer.from(await (await send('GET', base + digest)).arrayBuffer()), bytes);
  assert.equal((await send('GET', pending)).status, 404);
});
