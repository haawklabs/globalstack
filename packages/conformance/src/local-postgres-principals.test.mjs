import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import { createLocalPostgresAdministrator, installLocalPostgresPrincipalCatalog } from '../../azure-data-plane/src/local-postgres-principals.mjs';

const exec = promisify(execFile);
const docker = { skip: process.env.GLOBALSTACK_TEST_DOCKER !== '1', timeout: 120000 };

test('the Entra administrator administers the principals it creates, as on Azure', docker, async t => {
  const name = `gs-principals-${randomBytes(4).toString('hex')}`, password = randomBytes(24).toString('hex');
  await exec('docker', ['run', '-d', '--rm', '--name', name, '-p', '127.0.0.1::5432', '-e', `POSTGRES_PASSWORD=${password}`, '-e', 'POSTGRES_DB=app', 'postgres:16-alpine']);
  t.after(() => exec('docker', ['rm', '-f', name]).catch(() => {}));
  const port = Number(JSON.parse((await exec('docker', ['inspect', name])).stdout)[0].NetworkSettings.Ports['5432/tcp'][0].HostPort);
  const backend = { host: '127.0.0.1', port, user: 'postgres', password };
  for (let i = 0; ; i++) {
    const client = new pg.Client({ ...backend, database: 'app' });
    try { await client.connect(); await client.end(); break; } catch (error) { await client.end().catch(() => {}); if (i > 60) throw error; await new Promise(done => setTimeout(done, 500)); }
  }
  await installLocalPostgresPrincipalCatalog(backend);
  const admin = await createLocalPostgresAdministrator(backend, { user: 'entra-admin', password: randomBytes(24).toString('hex'), database: 'app' });
  const pool = new pg.Pool({ ...admin, database: 'postgres', max: 1 });
  t.after(() => pool.end());
  await pool.query('SELECT * FROM pg_catalog.pgaadauth_create_principal_with_oid($1, $2, $3, $4, $5)', ['reader', randomUUID(), 'service', false, false]);
  await pool.query('ALTER ROLE "reader" SET default_transaction_read_only = on');
  const setting = await pool.query("SELECT setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole WHERE r.rolname = 'reader'");
  assert.deepEqual(setting.rows[0].setconfig, ['default_transaction_read_only=on']);
  // Administration does not grant the principal's privileges or SET ROLE to it.
  await assert.rejects(pool.query('SET ROLE "reader"'), error => error.code === '42501');
  const member = await pool.query("SELECT admin_option, inherit_option, set_option FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid WHERE r.rolname = 'reader' AND m.member = (SELECT oid FROM pg_roles WHERE rolname = 'entra-admin')");
  assert.deepEqual(member.rows, [{ admin_option: true, inherit_option: false, set_option: false }]);
  // Roles it did not create stay out of reach.
  await assert.rejects(pool.query('ALTER ROLE "postgres" SET work_mem = \'64MB\''), error => error.code === '42501');
});
