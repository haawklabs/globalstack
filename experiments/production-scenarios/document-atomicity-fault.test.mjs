import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import test from 'node:test';
import pg from 'pg';
import { documentAtomicityFault } from './document-atomicity-fault.mjs';
import { registerDocumentAccess } from './document-app/access.mjs';
import { grantDocumentAccess } from './document-app/database-bootstrap.mjs';
import { commitRevision, documentIdentity, migrate } from './document-app/repository.mjs';

const exec = promisify(execFile);

test('the actual restricted worker rolls back clean metadata/revision when its outbox insertion fails', { timeout: 60000 }, async t => {
  const runId = randomBytes(6).toString('hex'), name = `gs-atomicity-test-${runId}`;
  const password = randomBytes(32).toString('hex');
  let pool, worker;
  t.after(async () => {
    await worker?.end(); await pool?.end();
    await exec('docker', ['rm', '-f', name]).catch(() => {});
  });
  await exec('docker', ['run', '-d', '--rm', '--name', name, '--memory', '512m', '--cpus', '1',
    '--pids-limit', '128', '--tmpfs', '/var/lib/postgresql/data:rw,size=268435456',
    '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_USER=pilot',
    '-e', 'POSTGRES_DB=documents', 'postgres:16-alpine'], { env: { ...process.env, POSTGRES_PASSWORD: password } });
  const info = JSON.parse((await exec('docker', ['inspect', name])).stdout)[0];
  const backend = { host: '127.0.0.1', port: Number(info.NetworkSettings.Ports['5432/tcp'][0].HostPort),
    database: 'documents', password, max: 2, connectionTimeoutMillis: 1000, statement_timeout: 10000 };
  pool = new pg.Pool({ ...backend, user: 'pilot' });
  const deadline = Date.now() + 20000;
  for (;;) {
    try { await pool.query('SELECT 1'); break; }
    catch (error) { if (Date.now() > deadline) throw error; await new Promise(done => setTimeout(done, 250)); }
  }
  await migrate(pool);
  await pool.query(`CREATE ROLE gs_atomic_worker LOGIN PASSWORD '${password}'; CREATE ROLE gs_atomic_ingress`);
  await grantDocumentAccess(pool, { workerRole: 'gs_atomic_worker', ingressRole: 'gs_atomic_ingress' });
  worker = new pg.Pool({ ...backend, user: 'gs_atomic_worker' });
  const tenantId = randomUUID(), uploadKey = randomUUID();
  const principal = { tenant: tenantId, subject: randomUUID(), groups: [] };
  const blobUrl = `https://fixture.blob.core.windows.net/landing/${uploadKey}/report.txt`;
  const documentId = documentIdentity(tenantId, blobUrl);
  await registerDocumentAccess(pool, principal, { blobUrl, fileName: 'report.txt', uploadKey, readGroups: [] });
  const input = { tenant: tenantId, blobUrl, fileName: 'report.txt', version: 'v1', sequence: '01', status: 'pending' };
  await commitRevision(worker, input);
  const fault = documentAtomicityFault({ runId, tenantId, documentId, uploadKey, workerRole: 'gs_atomic_worker' });
  const collision = documentAtomicityFault({ runId: randomBytes(6).toString('hex'), tenantId,
    documentId, uploadKey, workerRole: 'gs_atomic_worker' });
  await pool.query(`CREATE SEQUENCE public.${collision.name}_attempts`);
  await assert.rejects(collision.install(pool), /already exist/);
  await assert.rejects(collision.remove(pool), /No owned fault/);
  assert.ok((await pool.query('SELECT pg_catalog.to_regclass($1) AS name', [`public.${collision.name}_attempts`])).rows[0].name);
  await pool.query(`DROP SEQUENCE public.${collision.name}_attempts`);
  assert.equal((await fault.install(pool)).attempts, 0);
  // Repository fixture only. Live scenario proof separately requires real
  // scanner output and an application-triggered transaction.
  const clean = { ...input, status: 'clean', scan: { status: 'clean', sha256: 'a'.repeat(64),
    extractionStatus: 'completed', pages: [{ page: 1, text: 'atomicity fixture' }],
    engines: [{ engine: 'clamav', status: 'clean' }, { engine: 'yara', status: 'clean' }],
    provenance: { clamavDatabases: [{ file: 'fixture', sha256: 'b'.repeat(64) }], yaraRulesSha256: 'c'.repeat(64) } } };
  await assert.rejects(commitRevision(worker, clean), { code: 'P0001', message: 'controlled_outbox_failure' });
  assert.equal((await fault.read(pool)).attempts, 1);
  assert.deepEqual((await pool.query('SELECT scan_status, extracted_text FROM scanned_documents WHERE document_id=$1', [documentId])).rows,
    [{ scan_status: 'PENDING', extracted_text: null }]);
  assert.equal((await pool.query("SELECT count(*)::integer AS count FROM document_revisions WHERE document_id=$1 AND outcome->>'status'='clean'", [documentId])).rows[0].count, 0);
  assert.equal((await pool.query("SELECT count(*)::integer AS count FROM document_outbox WHERE document_id=$1 AND operation='upload'", [documentId])).rows[0].count, 0);
  const otherKey = randomUUID(), otherUrl = `https://fixture.blob.core.windows.net/landing/${otherKey}/report.txt`;
  await registerDocumentAccess(pool, principal, { blobUrl: otherUrl, fileName: 'report.txt', uploadKey: otherKey, readGroups: [] });
  assert.equal((await commitRevision(worker, { ...clean, blobUrl: otherUrl })).state, 'committed');
  assert.equal((await fault.read(pool)).attempts, 1);
  assert.deepEqual(await fault.remove(pool), { triggerAbsent: true, functionAbsent: true, sequenceAbsent: true });
  assert.equal((await commitRevision(worker, clean)).state, 'committed');
});

test('invalid SQL identities are rejected before any database operation', () => {
  const valid = { runId: '012345abcdef', tenantId: randomUUID(), documentId: randomUUID(), uploadKey: randomUUID(), workerRole: 'worker' };
  for (const [key, value] of [['runId', 'foreign'], ['tenantId', "x'"], ['workerRole', 'worker; DROP ROLE worker']]) {
    assert.throws(() => documentAtomicityFault({ ...valid, [key]: value }));
  }
});

test('an expired installation window cannot acquire a database connection', async () => {
  const fault = documentAtomicityFault({ runId: '012345abcdef', tenantId: randomUUID(),
    documentId: randomUUID(), uploadKey: randomUUID(), workerRole: 'worker' });
  let connected = false;
  await assert.rejects(fault.install({ connect() { connected = true; } }, { deadline: 0 }));
  assert.equal(connected, false);
});
