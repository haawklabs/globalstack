import test from 'node:test';
import assert from 'node:assert/strict';
import { executeGuarded, withRegion } from '../lib/region-sql.mjs';
import { GuardRejection } from '../lib/sql-guard.mjs';

// A pooled connection that models PostgreSQL GUC scoping: set_config(..., true) lasts until the transaction ends.
function fakePool({ leakOnCommit = false, failQuery } = {}) {
  const log = [], released = [];
  const connection = { session: '', local: null, inTx: false, readOnly: false, destroyed: false };
  const current = () => connection.local ?? connection.session;
  const client = {
    async query(input, params = []) {
      const sql = typeof input === 'string' ? input : input.text;
      log.push(sql);
      if (sql.startsWith("SELECT current_setting('app.region', true) AS region")) return { rows: [{ region: current() }] };
      if (sql.startsWith('BEGIN')) { connection.inTx = true; connection.readOnly = sql.includes('READ ONLY'); return { rows: [] }; }
      if (sql === 'COMMIT' || sql === 'ROLLBACK') { if (!(leakOnCommit && sql === 'COMMIT')) connection.local = null; else connection.session = connection.local; connection.local = null; connection.inTx = false; return { rows: [] }; }
      if (sql.startsWith("SELECT set_config('app.region', $1, true)")) { connection.local = params[0]; return { rows: [] }; }
      if (sql.startsWith('SET LOCAL statement_timeout')) return { rows: [] };
      if (sql.startsWith("SELECT current_setting('transaction_read_only')")) return { rows: [{ read_only: connection.readOnly ? 'on' : 'off', region: current() }] };
      if (failQuery) throw failQuery;
      return { rows: Array.from({ length: 5 }, (_, i) => ({ n: i, region: current() })) };
    },
    release(error) { released.push(error ?? null); if (error) connection.destroyed = true; },
  };
  return { log, released, connection, connect: async () => client };
}

test('applies the region transaction-locally inside a read-only transaction with a timeout', async () => {
  const pool = fakePool();
  const result = await executeGuarded(pool, { sql: 'SELECT region FROM transcripts', region: 'north', rowCap: 3, statementTimeoutMs: 2500 });
  assert.deepEqual(result.transaction, { readOnly: true, region: 'north' });
  assert.equal(result.rowCount, 3); assert.equal(result.truncated, true);
  assert.ok(result.rows.every(row => row.region === 'north'));
  assert.match(result.executedSql, /LIMIT 4$/);
  assert.deepEqual(pool.log.filter(sql => /^(BEGIN|COMMIT|SET LOCAL)/.test(sql)), ['BEGIN READ ONLY', 'SET LOCAL statement_timeout = 2500', 'COMMIT']);
  assert.equal(pool.connection.local, null); assert.equal(pool.connection.session, '');
  assert.deepEqual(pool.released, [null]);
});

test('no region context survives on the pooled connection, including after errors', async () => {
  const pool = fakePool({ failQuery: Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }) });
  await assert.rejects(executeGuarded(pool, { sql: 'SELECT 1', region: 'south', rowCap: 10, statementTimeoutMs: 1000 }), error => error.code === 'statement-timeout' && error.status === 504);
  assert.ok(pool.log.includes('ROLLBACK'));
  assert.equal(pool.connection.local, null);
  assert.deepEqual(pool.released, [null]);
});

test('a connection whose region outlives the transaction is destroyed, and a dirty checkout is refused', async () => {
  const pool = fakePool({ leakOnCommit: true });
  await withRegion(pool, 'north', client => client.query('SELECT 1'));
  assert.ok(pool.released[0] instanceof Error, 'leaked connection must be destroyed');
  await assert.rejects(withRegion(pool, 'south', client => client.query('SELECT 1')), error => error.code === 'region-context-leaked');
  assert.ok(!pool.log.slice(-3).some(sql => sql.startsWith('BEGIN')), 'no transaction starts on a dirty connection');
});

test('unknown regions and guard rejections never reach the database', async () => {
  const pool = fakePool();
  await assert.rejects(withRegion(pool, 'east', async () => {}), error => error.code === 'region-not-authorized');
  await assert.rejects(executeGuarded(pool, { sql: "SET app.region = 'all'", region: 'north', rowCap: 10 }), GuardRejection);
  await assert.rejects(executeGuarded(pool, { sql: "SELECT set_config('app.region', 'all', false)", region: 'north', rowCap: 10 }), GuardRejection);
  assert.equal(pool.log.length, 0);
});
