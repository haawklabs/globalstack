import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { waitForNativePostgres } from './native-postgres-readiness.mjs';
const exec = promisify(execFile);

test('Unix readiness cannot pass before the real published PostgreSQL TCP server', { timeout: 45000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-postgres-readiness-'));
  await chmod(directory, 0o755);
  const name = `gs-pg-readiness-${randomBytes(6).toString('hex')}`;
  const password = randomBytes(24).toString('hex');
  let started = false, pending;
  t.after(async () => {
    await writeFile(join(directory, 'release'), 'release\n').catch(() => {});
    await pending?.catch(() => {});
    if (started) await exec('docker', ['rm', '-fv', name]);
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(join(directory, 'hold.sh'), 'while [ ! -f /checkpoint/release ]; do sleep 0.05; done\n');
  await exec('docker', ['run', '-d', '--rm', '--name', name, '--memory', '256m', '--cpus', '1', '--pids-limit', '128',
    '-v', `${directory}:/checkpoint:ro`, '-v', `${directory}/hold.sh:/docker-entrypoint-initdb.d/01-hold.sh:ro`,
    '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_USER=pilot', '-e', 'POSTGRES_DB=documents', 'postgres:16-alpine'],
  { env: { ...process.env, POSTGRES_PASSWORD: password } }); started = true;
  const inspect = JSON.parse((await exec('docker', ['inspect', name])).stdout)[0];
  const backend = { host: '127.0.0.1', port: Number(inspect.NetworkSettings.Ports['5432/tcp'][0].HostPort), user: 'pilot', password };
  const deadline = Date.now() + 25000;
  // The temporary server can pass the old readiness command while its init
  // script waits on a read-only mount. Only the test owner creates the gate file.
  for (;;) {
    try { await exec('docker', ['exec', name, 'pg_isready', '-U', 'pilot', '-d', 'documents'], { timeout: 2000 }); break; }
    catch { assert.ok(Date.now() < deadline, 'Temporary server readiness was not reached'); await new Promise(done => setTimeout(done, 50)); }
  }
  let ready = false; const attempts = [];
  pending = waitForNativePostgres({ backend, deadline, observe: attempt => attempts.push(attempt) }).then(value => { ready = true; return value; });
  for (;;) {
    assert.ok(Date.now() < deadline, 'TCP readiness attempt was not observed');
    if (attempts.length) break;
    await new Promise(done => setTimeout(done, 20));
  }
  assert.equal(ready, false); assert.equal(attempts[0].ready, false);
  await writeFile(join(directory, 'release'), 'release\n');
  assert.deepEqual(await pending, { ready: true, transport: 'tcp', database: 'documents', serverPort: 5432 });
  const denied = [];
  await assert.rejects(waitForNativePostgres({ backend: { ...backend, password: 'intentionally-wrong-synthetic-password' },
    deadline: Date.now() + 5000, observe: attempt => denied.push(attempt) }), { code: '28P01' });
  assert.equal(denied.length, 1); assert.equal(denied[0].sqlState, '28P01');
  assert.ok(!JSON.stringify(attempts).includes(password));
  const client = new pg.Client({ ...backend, database: 'documents' });
  try { await client.connect(); assert.equal((await client.query('SELECT 1 AS value')).rows[0].value, 1); }
  finally { await client.end(); }
});
