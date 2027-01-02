import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';

const require = createRequire(new URL('../../../experiments/production-scenarios/support-agent-app/package.json', import.meta.url));
const { ConnectionPool } = require('mssql');
const docker = promisify(execFile);
const objects = async kind => (await docker('docker', kind === 'ps'
  ? ['ps', '-aq', '--filter', 'label=globalstack.engine=azure-sql']
  : ['network', 'ls', '--quiet', '--filter', 'name=gs-sql-'], { timeout: 10000 })).stdout.trim();

test('the running emulator serves encrypted Azure SQL queries and cleans up its backend', { timeout: 420000 }, async t => {
  const before = await Promise.all(['ps', 'network'].map(objects));
  const directory = await mkdtemp(join(tmpdir(), 'gs-sql-process-'));
  const ports = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, '0']));
  const password = `Gs!${randomBytes(20).toString('hex')}`;
  const child = fork(new URL('../../../apps/emulator/server.mjs', import.meta.url), [], { silent: true, env: {
    ...ports, PATH: process.env.PATH, GLOBALSTACK_HOST: '127.0.0.1', GLOBALSTACK_OUTBOUND: 'deny', GLOBALSTACK_IOTHUB_MQTT_PORT: 'off',
    GLOBALSTACK_SQL_PORT: '0', GLOBALSTACK_TLS_DIR: directory, GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1',
    GLOBALSTACK_ACCEPT_MICROSOFT_EULA: process.env.GLOBALSTACK_ACCEPT_MICROSOFT_EULA,
    GLOBALSTACK_WORKLOAD_GATEWAY: process.env.GLOBALSTACK_WORKLOAD_GATEWAY,
  } });
  let disclosed = false;
  for (const stream of [child.stdout, child.stderr]) {
    let tail = '';
    stream.on('data', chunk => {
      const text = tail + chunk;
      disclosed ||= text.includes(password);
      tail = text.slice(1 - password.length);
    });
  }
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill('SIGTERM');
    const deadline = new AbortController();
    try {
      const [code] = await Promise.race([exited, delay(60000, undefined, { signal: deadline.signal }).then(() => {
        child.kill('SIGKILL');
        throw new Error('Emulator did not stop within 60 seconds.');
      })]);
      assert.equal(code, 0, 'Emulator exit code');
      assert.equal(disclosed, false, 'The emulator logged the template password.');
      assert.deepEqual(await Promise.all(['ps', 'network'].map(objects)), before);
    } finally {
      deadline.abort();
      await rm(directory, { recursive: true, force: true });
    }
  });
  const [ready] = await Promise.race([once(child, 'message', { signal: AbortSignal.timeout(30000) }), exited]);
  assert.equal(ready?.type, 'ready');
  assert.ok(ready.ports.sql > 0);

  const api = `http://127.0.0.1:${ready.ports.arm}`;
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/sql-process';
  const name = 'sql-process';
  const server = `${group}/providers/Microsoft.Sql/servers/${name}`, db = `${server}/databases/orders`;
  const snapshot = '/_globalstack/snapshots/sql';
  const location = 'swedencentral';
  const serverBody = { location, properties: { administratorLogin: 'sqladmin', administratorLoginPassword: password, publicNetworkAccess: 'Enabled' } };
  async function arm(method, path, body, version = '2023-08-01') {
    const headers = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
    let url = `${api}${path}?api-version=${version}`;
    for (let attempt = 0; attempt < 20; attempt++) {
      const response = await fetch(url, { method, body: JSON.stringify(body), headers, signal: AbortSignal.timeout(10000) });
      const text = await response.text();
      assert.equal(text.includes(password), false, 'An ARM response disclosed the template password.');
      assert.ok(response.ok, `${method} ${path} returned ${response.status}`);
      const next = response.headers.get('azure-asyncoperation') ?? response.headers.get('location');
      if (response.status !== 202 || !next) return text ? JSON.parse(text) : null;
      const poll = new URL(next, api);
      assert.equal(poll.origin, api);
      url = poll.href; method = 'GET'; body = undefined;
      await delay(100);
    }
    assert.fail(`${path} did not finish provisioning.`);
  }
  const health = await arm('GET', '/_globalstack/health');
  assert.deepEqual(health.endpoints.sql, { port: ready.ports.sql, scheme: 'tds' });
  const ca = await readFile(ready.sqlCertificateFile, 'utf8');
  const alias = `${name}.sql.localhost`, port = ready.ports.sql;
  const config = { server: alias, port, database: 'orders', user: 'sqladmin', password, connectionTimeout: 160000, requestTimeout: 10000,
    options: { encrypt: true, trustServerCertificate: false, cryptoCredentialsDetails: { ca },
      connector: async () => connect(port, '127.0.0.1') } };
  async function query(batch, changes = {}) {
    const pool = new ConnectionPool({ ...config, ...changes });
    try {
      await pool.connect();
      return batch ? (await pool.request().batch(batch)).recordset : undefined;
    } finally { await pool.close(); }
  }
  const absent = async () => assert.deepEqual(await query("SELECT OBJECT_ID('dbo.orders') AS id"), [{ id: null }]);

  await arm('PUT', group, { location }, '2021-04-01');
  await arm('PUT', server, serverBody);
  await arm('PUT', db, { location });
  await assert.rejects(query(), /Client with IP address.*is not allowed/);
  await arm('PUT', server + '/firewallRules/local', { properties: { startIpAddress: '127.0.0.1', endIpAddress: '127.0.0.1' } });
  await assert.rejects(query(undefined, { password: 'incorrect' }), /Login failed for user/);
  await assert.rejects(query(undefined, { database: 'missing' }), /Cannot open database "missing"/);
  await assert.rejects(query(undefined, { server: 'wrong.other.localhost' }), /certificate|altnames/i);
  await query('CREATE TABLE dbo.orders (id int NOT NULL); INSERT dbo.orders VALUES (42);');
  const running = (await objects('ps')).split('\n').filter(id => id && !before[0].split('\n').includes(id));
  assert.equal(running.length, 1);
  const { stdout: containerConfig } = await docker('docker', ['inspect', '--format', '{{json .Config.Env}} {{json .Config.Cmd}}', running[0]], { timeout: 10000 });
  assert.equal(containerConfig.includes(password), false, 'The Docker configuration disclosed the template password.');
  assert.deepEqual(await query('SELECT id FROM dbo.orders', { server: '127.0.0.1', user: `sqladmin@${name}` }), [{ id: 42 }]);
  await arm('PUT', server, { ...serverBody, properties: { ...serverBody.properties, publicNetworkAccess: 'Disabled' } });
  await assert.rejects(query(), /Deny Public Network Access/);
  await arm('PUT', server, serverBody);

  const workspace = `${group}/providers/Microsoft.Synapse/workspaces/${name}`;
  const pool = workspace + '/sqlPools/orders', rules = workspace + '/firewallRules';
  const synapse = (method, path, body) => arm(method, path, body, '2021-06-01');
  const dedicated = { server: `${name}.synapse.localhost` };
  await synapse('PUT', workspace, { location, identity: { type: 'SystemAssigned' }, properties: {
    sqlAdministratorLogin: 'sqladmin', sqlAdministratorLoginPassword: password,
    defaultDataLakeStorage: { accountUrl: 'https://sqllake.dfs.core.windows.net', filesystem: 'data' },
  } });
  await arm('GET', '/_globalstack/state');
  await synapse('PUT', pool, { location, sku: { name: 'DW100c' } });
  await assert.rejects(query(undefined, dedicated), /Client with IP address.*is not allowed/);
  await synapse('PUT', rules + '/local', { properties: { startIpAddress: '127.0.0.1', endIpAddress: '127.0.0.1' } });
  assert.equal((await synapse('GET', rules + '/local')).properties.startIpAddress, '127.0.0.1');
  assert.deepEqual((await synapse('GET', rules)).value.map(rule => rule.name.split('/').at(-1)), ['local']);
  await query('CREATE TABLE dbo.orders (id int NOT NULL); INSERT dbo.orders VALUES (27);', dedicated);
  await synapse('PUT', pool, { location, sku: { name: 'DW200c' } });
  assert.deepEqual(await query('SELECT id FROM dbo.orders', dedicated), [{ id: 27 }]);
  assert.deepEqual(await query('SELECT id FROM dbo.orders'), [{ id: 42 }]);
  await query('DROP TABLE dbo.orders; CREATE TABLE dbo.before_delete (id int);', dedicated);
  await synapse('DELETE', pool);
  await assert.rejects(query(undefined, dedicated), /Cannot open database "orders"/);
  await synapse('PUT', pool, { location, sku: { name: 'DW100c' } });
  assert.deepEqual(await query("SELECT OBJECT_ID('dbo.before_delete') AS id", dedicated), [{ id: null }]);
  await synapse('DELETE', rules + '/local');
  await assert.rejects(query(undefined, dedicated), /Client with IP address.*is not allowed/);
  await synapse('DELETE', workspace);
  await assert.rejects(query(undefined, dedicated), /Cannot open server requested by the login/);
  const cleanupDeadline = Date.now() + 30000;
  const active = async () => (await objects('ps')).split('\n').filter(id => id && !before[0].split('\n').includes(id));
  let remaining = await active();
  while (remaining.length > running.length && Date.now() < cleanupDeadline) {
    await delay(200);
    remaining = await active();
  }
  assert.deepEqual(remaining, running);

  await arm('PUT', snapshot);
  await arm('POST', snapshot + '/restore');
  await absent();
  await query('CREATE TABLE dbo.orders (id int NOT NULL); INSERT dbo.orders VALUES (42);');
  await arm('DELETE', db);
  await arm('PUT', db, { location });
  await absent();
  await query('CREATE TABLE dbo.orders (id int NOT NULL); INSERT dbo.orders VALUES (42);');
  await arm('DELETE', '/_globalstack/state');
  await assert.rejects(query(), /Cannot open server requested by the login/);
  await arm('PUT', group, { location }, '2021-04-01');
  await arm('PUT', server, serverBody);
  await arm('PUT', db, { location });
  await arm('PUT', server + '/firewallRules/local', { properties: { startIpAddress: '127.0.0.1', endIpAddress: '127.0.0.1' } });
  await absent();
});
