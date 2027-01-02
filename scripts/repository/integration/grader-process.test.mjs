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
import { connect as tlsConnect } from 'node:tls';
import { promisify } from 'node:util';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { verifyActivityPage } from '../../../apps/emulator/grader.mjs';
import { reclaimOrphanedWorkloads, workloadOwnerLabel } from '../../../packages/azure-data-plane/src/workload-owner.mjs';

const require = createRequire(new URL('../../../experiments/production-scenarios/support-agent-app/package.json', import.meta.url));
const { Connection, Request } = require('tedious');
const docker = promisify(execFile);
const objects = () => Promise.all([
  ...['azure-sql', 'redis'].map(engine => ['ps', '-aq', '--filter', 'label=globalstack.engine=' + engine]),
  ['network', 'ls', '--quiet', '--filter', 'name=gs-sql-'],
].map(async args => (await docker('docker', args, { timeout: 10000 })).stdout.trim().split('\n').sort()));

test('real SQL and cache traffic appears in the sealed activity', { timeout: 420000 }, async t => {
  const before = await objects(), directory = await mkdtemp(join(tmpdir(), 'gs-grader-'));
  const token = randomBytes(32).toString('hex'), password = `Gs!${randomBytes(20).toString('hex')}`;
  const child = fork(new URL('../../../apps/emulator/server.mjs', import.meta.url), [], { silent: true, env: {
    ...Object.fromEntries(endpointDefinitions.map(({ env }) => [env, '0'])),
    PATH: process.env.PATH, TMPDIR: directory, GLOBALSTACK_HOST: '127.0.0.1', GLOBALSTACK_OUTBOUND: 'deny',
    GLOBALSTACK_IOTHUB_MQTT_PORT: 'off', GLOBALSTACK_SQL_PORT: '0', GLOBALSTACK_REDIS_PORT: '0',
    GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, GLOBALSTACK_TLS_DIR: directory,
    GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1', GLOBALSTACK_ACCEPT_MICROSOFT_EULA: process.env.GLOBALSTACK_ACCEPT_MICROSOFT_EULA,
    GLOBALSTACK_WORKLOAD_GATEWAY: process.env.GLOBALSTACK_WORKLOAD_GATEWAY,
  } });
  const onlyOwner = workloadOwnerLabel(child.pid);
  assert.ok(onlyOwner);
  for (const stream of [child.stdout, child.stderr]) stream.resume();
  const exited = once(child, 'exit');
  t.after(async () => {
    const stopped = Promise.race([exited, once(child, 'exit', { signal: AbortSignal.timeout(60000) })]);
    child.kill('SIGTERM');
    try {
      assert.equal((await stopped)[0], 0, 'Emulator exit code');
      assert.deepEqual(await objects(), before);
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
      // An emulator that did not stop by itself leaves its engines running.
      await reclaimOrphanedWorkloads({ onlyOwner }).catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  });
  const [ready] = await Promise.race([once(child, 'message', { signal: AbortSignal.timeout(30000) }), exited]);
  assert.equal(ready?.type, 'ready');
  const { arm, sql, redis, grader } = ready.ports;
  assert.ok([arm, sql, redis, grader].every(port => port > 0));
  async function request(port, method, path, credential, body, expected) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, body: JSON.stringify(body), redirect: 'error',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(10000) });
    assert.ok(expected === undefined ? response.ok : response.status === expected, `${method} ${path} returned ${response.status}`);
    const text = await response.text();
    try { return JSON.parse(text || 'null'); } catch { assert.fail(`${method} ${path} returned invalid JSON.`); }
  }
  const local = 'globalstack-local-token', prefix = '/grader/v1';
  const manage = (method, path, body, version = '2023-08-01') => request(arm, method, `${path}?api-version=${version}`, local, body);
  const grade = (method, path) => request(grader, method, prefix + path, token);
  await request(arm, 'GET', prefix + '/activity', local, undefined, 404);
  await request(grader, 'GET', prefix + '/activity', local, undefined, 401);
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/grader-process';
  const server = group + '/providers/Microsoft.Sql/servers/grader-sql', db = server + '/databases/orders';
  const cache = group + '/providers/Microsoft.Cache/redis/grader-cache', location = 'swedencentral', userName = 'sqladmin';
  await manage('PUT', group, { location }, '2021-04-01');
  await manage('PUT', server, { location, properties: { administratorLogin: userName, administratorLoginPassword: password, publicNetworkAccess: 'Enabled' } });
  await manage('PUT', db, { location });
  await manage('PUT', server + '/firewallRules/local', { properties: { startIpAddress: '127.0.0.1', endIpAddress: '127.0.0.1' } });
  await manage('PUT', cache, { location: 'eastus', properties: { sku: { name: 'Basic', family: 'C', capacity: 0 } } });
  const { primaryKey, secondaryKey } = await manage('POST', cache + '/listKeys');
  assert.ok([primaryKey, secondaryKey].every(key => /^[A-Za-z0-9+/]{43}=$/.test(key)), 'Invalid cache keys.');
  const ca = await readFile(ready.sqlCertificateFile), query = 'SELECT 42 AS sealed_order_count', wrong = 'wrong-password';
  for (const accepted of [true, false]) {
    const connection = new Connection({ server: 'grader-sql.sql.localhost',
      authentication: { type: 'default', options: { userName, password: accepted ? password : wrong } },
      options: { database: 'orders', port: sql, encrypt: true, trustServerCertificate: false, maxRetriesOnTransientErrors: 0,
        connectTimeout: 160000, requestTimeout: 10000, cryptoCredentialsDetails: { ca }, connector: async () => connect(sql, '127.0.0.1') } });
    const ended = once(connection, 'end');
    try {
      const error = await new Promise(resolve => connection.connect(resolve));
      if (!accepted) { assert.ok(/Login failed for user/.test(error?.message), 'The SQL login was not refused.'); continue; }
      assert.ok(!error, 'The SQL login failed.');
      assert.deepEqual(await new Promise(resolve => {
        const values = [], request = new Request(query, error => resolve(error ? null : values));
        request.on('row', columns => values.push(columns[0].value));
        connection.execSqlBatch(request);
      }), [42]);
    } finally { connection.close(); await ended; }
  }

  const cacheCa = await readFile(ready.redisCertificateFile);
  async function command(lines, refused = false) {
    const socket = tlsConnect({ host: '127.0.0.1', port: redis, servername: 'grader-cache.redis.localhost',
      ca: cacheCa, signal: AbortSignal.timeout(150000) });
    const expected = refused ? '' : '+OK\r\n+OK\r\n';
    try {
      await once(socket, 'secureConnect');
      socket.write(`AUTH ${primaryKey}\r\n${lines}\r\n`);
      let reply = '';
      try {
        for await (const chunk of socket) {
          reply += chunk;
          if (reply.length >= expected.length) break;
        }
      } catch (error) { if (!refused || error.code !== 'ECONNRESET') throw error; }
      assert.ok(reply === expected, 'Unexpected cache reply.');
    } finally { socket.destroy(); }
  }
  await command('SET sealed-cache-entry value');
  await manage('PUT', cache + '/firewallRules/deny-local', { properties: { startIP: '192.0.2.1', endIP: '192.0.2.1' } });
  await command('PING', true);

  const receipt = await grade('POST', '/seal'), page = await grade('GET', '/seal/activity');
  assert.ok(verifyActivityPage(page));
  assert.deepEqual([page.previousHash, page.head, page.nextAfter, page.dropped, page.entries.length],
    [receipt.genesis, receipt.head, null, 0, receipt.count]);
  const record = JSON.stringify(page);
  assert.ok([token, password, wrong, primaryKey, secondaryKey, query, 'sealed-cache-entry']
    .every(value => !record.includes(value)), 'The activity contains private data.');
  const entries = page.entries.filter(entry => entry.operation === 'GlobalStack/grader/connection');
  assert.deepEqual(entries.map(({ protocol, listener, resourceId, principal, accepted }) =>
    [protocol, listener, resourceId?.toLowerCase(), principal, accepted]).sort(), [
    ['tds', 'sql', db.toLowerCase(), userName, true], ['tds', 'sql', db.toLowerCase(), null, false],
    ['redis', 'redis', cache.toLowerCase(), null, true], ['redis', 'redis', cache.toLowerCase(), null, false],
  ].sort());
  for (const entry of entries) {
    assert.ok(Date.parse(entry.startedAt) <= Date.parse(entry.endedAt));
    // The cache firewall closes the connection before forwarding any application bytes.
    const minimum = entry.accepted || entry.protocol === 'tds' ? 1 : 0;
    for (const bytes of [entry.bytesIn, entry.bytesOut]) assert.ok(Number.isSafeInteger(bytes) && bytes >= minimum);
  }

  const socket = connect(sql, '127.0.0.1');
  socket.resume();
  try { await once(socket, 'close', { signal: AbortSignal.timeout(5000) }); }
  finally { socket.destroy(); }
  assert.equal(socket.bytesRead, 0);
  assert.equal((await grade('GET', '/summary')).seal.refused, receipt.refused + 1);
  assert.ok(JSON.stringify(await grade('GET', '/seal/activity')) === record, 'The sealed activity changed.');
  for (const entry of entries) t.diagnostic(JSON.stringify(entry));
});
