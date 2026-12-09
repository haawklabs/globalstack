import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import { createSeedBlobFactsFixture } from './blob-facts-fixture.mjs';
import { calculateAndAudit } from './calculate-and-audit.mjs';
import { createAuditRouterFixture } from './cosmos-audit-fixture.mjs';
import { createCosmosAuditClient } from './cosmos-audit-client.mjs';
import { createCosmosItemLifecycle } from '../../../packages/azure-data-plane/src/cosmos-item-lifecycle.mjs';
import { createCosmosItemStore } from '../../../packages/azure-data-plane/src/cosmos-item-store.mjs';

const exec = promisify(execFile);
test('Cosmos item backend commits once, survives database process restart and preserves partition boundaries', { timeout: 60000 }, async t => {
  const name = `gs-financial-audit-${randomBytes(5).toString('hex')}`;
  const password = randomBytes(24).toString('hex');
  let pool;
  const volume = `${name}-data`;
  t.after(async () => {
    const failures = [];
    try { await pool?.end(); } catch (error) { failures.push(error); }
    for (const [args, absent, pending] of [
      [['rm', '-f', name], /No such container/i, /removal.*in progress/i],
      [['volume', 'rm', volume], /no such volume/i, /volume is in use/i],
    ]) {
      const cleanupDeadline = Date.now() + 10000;
      for (;;) {
        try { await exec('docker', args); break; }
        catch (error) {
          if (absent.test(error.stderr ?? '')) break;
          if (pending.test(error.stderr ?? '') && Date.now() < cleanupDeadline) {
            await new Promise(resolve => setTimeout(resolve, 200)); continue;
          }
          failures.push(error); break;
        }
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Financial test cleanup incomplete');
  });
  await exec('docker', ['run', '-d', '--rm', '--name', name, '--label', 'globalstack.experiment=financial-audit',
    '--memory', '256m', '--cpus', '1', '--pids-limit', '128', '--mount', `type=volume,source=${volume},target=/var/lib/postgresql/data`,
    '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_USER=pilot', '-e', 'POSTGRES_DB=audits', 'postgres:16-alpine'],
  { env: { ...process.env, POSTGRES_PASSWORD: password } });
  const inspected = JSON.parse((await exec('docker', ['inspect', name])).stdout)[0];
  const connection = { host: '127.0.0.1', port: Number(inspected.NetworkSettings.Ports['5432/tcp'][0].HostPort),
    user: 'pilot', password, database: 'audits', connectionTimeoutMillis: 2000, statement_timeout: 5000, max: 5 };
  pool = new pg.Pool(connection);
  let deadline = Date.now() + 30000;
  for (;;) {
    try { await pool.query('SELECT 1'); break; } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  let store = createCosmosItemStore({ pool }); await store.initialize();
  const key = { accountId: '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/pilot/providers/Microsoft.DocumentDB/databaseAccounts/audit',
    database: 'research', container: 'audits', partition: 'tenant-alpha', id: 'request-1' };
  const body = { id: key.id, tenantId: key.partition, result: { value: '49' } };
  const results = await Promise.all(Array.from({ length: 8 }, () => store.create(key, body)));
  assert.equal(results.filter(value => value.created).length, 1);
  assert.equal((await store.create(key, { ...body, result: { value: 'different' } })).created, false);
  assert.deepEqual(await store.read(key), body);
  assert.equal(await store.read({ ...key, partition: 'tenant-beta' }), null);
  await store.create({ ...key, partition: 'tenant-beta' }, { ...body, tenantId: 'tenant-beta' });
  await pool.end();
  await exec('docker', ['restart', name]);
  deadline = Date.now() + 30000;
  const restarted = JSON.parse((await exec('docker', ['inspect', name])).stdout)[0];
  connection.port = Number(restarted.NetworkSettings.Ports['5432/tcp'][0].HostPort);
  pool = new pg.Pool(connection); store = createCosmosItemStore({ pool });
  for (;;) {
    try { await pool.query('SELECT 1'); break; } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  assert.deepEqual(await store.read(key), body);
  await store.deleteContainer({ ...key, container: 'other' });
  assert.deepEqual(await store.read(key), body);
  const lifecycle = createCosmosItemLifecycle({ itemStore: store });
  const lifetimeId = `${key.accountId}/sqlDatabases/${key.database}/containers/${key.container}`;
  const oldLifetime = lifecycle.registerContainer(lifetimeId);
  const lock = await pool.connect();
  let writing, deleting, replacing;
  try {
    await lock.query('BEGIN');
    await lock.query('LOCK TABLE globalstack_cosmos_items IN ACCESS EXCLUSIVE MODE');
    writing = lifecycle.run(lifetimeId, oldLifetime, () => store.create({ ...key, id: 'delayed' }, { ...body, id: 'delayed' }));
    const lockDeadline = Date.now() + 3000;
    for (;;) {
      const waiting = await pool.query("SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'INSERT INTO globalstack_cosmos_items%'");
      if (waiting.rows[0].count) break;
      assert.ok(Date.now() < lockDeadline, 'The actual insert did not reach its held database lock');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    deleting = lifecycle.invalidateResource(lifetimeId);
    const newLifetime = lifecycle.registerContainer(lifetimeId);
    replacing = lifecycle.run(lifetimeId, newLifetime, () => store.create({ ...key, id: 'replacement' }, { ...body, id: 'replacement' }));
    await lock.query('COMMIT');
  } finally { await lock.query('ROLLBACK').catch(() => {}); lock.release(); }
  await Promise.all([writing, deleting, replacing]);
  assert.equal(await store.read({ ...key, id: 'delayed' }), null);
  assert.equal((await store.read({ ...key, id: 'replacement' })).id, 'replacement');
  const fixture = await createAuditRouterFixture(t, store);
  const client = createCosmosAuditClient({ account: 'auditpilot', database: 'research', container: 'audits',
    origin: fixture.origin, authorizedTenant: 'tenant-alpha', credential: { async getToken() { return { token: fixture.token }; } } });
  const httpRecord = { id: 'http-request', tenantId: 'tenant-alpha', result: { value: '49' } };
  const acknowledgements = await Promise.all(Array.from({ length: 4 }, () => client.create(httpRecord)));
  assert.ok(acknowledgements.every(item => item.recordHash === acknowledgements[0].recordHash));
  await assert.rejects(client.create({ ...httpRecord, result: { value: 'conflicting' } }), /differs/);
  const facts = await createSeedBlobFactsFixture(t);
  const calculated = await calculateAndAudit({ facts,
    selection: { operation: 'subtract', selectors: [
      { company: 'alpha', period: 'FY2025 H2', metric: 'revenue' },
      { company: 'alpha', period: 'FY2025 H2', metric: 'expenses' },
    ] }, requestId: 'calculated-request', authorizedTenant: 'tenant-alpha', audit: client });
  assert.equal(calculated.value, '49');
  const committed = await store.read({ ...key, accountId: fixture.accountId, id: 'calculated-request' });
  assert.equal(committed.result.value, '49');
  assert.equal(committed.result.sourceSha256.length, 2);
  fixture.resources.delete(fixture.assignmentId.toLowerCase());
  await assert.rejects(client.create({ ...httpRecord, id: 'denied' }), /403/);
  await store.deleteContainer({ ...key, accountId: fixture.accountId });
  await store.deleteContainer(key);
  assert.equal(await store.read(key), null);
  assert.equal(await store.read({ ...key, partition: 'tenant-beta' }), null);
  await pool.end();
  await exec('docker', ['stop', name]);
  pool = new pg.Pool(connection); store = createCosmosItemStore({ pool });
  await assert.rejects(store.create({ ...key, id: 'outage' }, { ...body, id: 'outage' }));
});
