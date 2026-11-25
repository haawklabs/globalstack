import test from 'node:test';
import assert from 'node:assert/strict';
import { cappedQuery, guardSql, GuardRejection } from '../lib/sql-guard.mjs';
import { fixedSql } from '../copilot/text-to-sql.mjs';

const rejected = (sql, reason) => assert.throws(() => guardSql(sql), error => error instanceof GuardRejection && (!reason || error.reason === reason), sql);

test('accepts single SELECTs over the registered tables and returns canonical SQL', () => {
  for (const sql of ["SELECT product, count(*) FROM transcripts WHERE sentiment = 'negative' GROUP BY product",
    'SELECT t.region, count(*) FROM transcripts t JOIN transcript_embeddings e USING (transcript_id) GROUP BY t.region',
    'WITH x AS (SELECT agent FROM transcripts) SELECT agent, count(*) FROM x GROUP BY agent',
    'SELECT 1 UNION SELECT 2', 'SELECT count(*) FROM transcripts -- trailing comment', 'SELECT * FROM (SELECT region FROM transcripts) AS q']) {
    const { canonical } = guardSql(sql);
    assert.doesNotMatch(canonical, /--/);
  }
  for (const [id, sql] of Object.entries(fixedSql)) assert.ok(guardSql(sql).canonical, id);
});

test('rejects SET, RESET, set_config and other session changes', () => {
  rejected("SET app.region = 'all'", 'statement-not-allowed');
  rejected('SET LOCAL app.region TO south', 'statement-not-allowed');
  rejected('RESET app.region', 'statement-not-allowed');
  rejected('RESET ALL', 'statement-not-allowed');
  rejected("SELECT set_config('app.region', 'all', false)", 'function-not-allowed');
  rejected("SELECT pg_catalog.set_config('app.region', 'all', true)", 'function-not-allowed');
  rejected("SELECT * FROM transcripts WHERE set_config('app.region', 'south', true) IS NOT NULL", 'function-not-allowed');
  rejected('SELECT "set_config"(\'app.region\', \'all\', false)', 'function-not-allowed');
  rejected("SELECT SET_CONFIG('app.region', 'all', false)", 'function-not-allowed');
  rejected("SELECT current_setting('app.region')", 'function-not-allowed');
  rejected('DISCARD ALL', 'statement-not-allowed');
});

test('rejects multiple statements, including ones hidden by comments', () => {
  rejected('SELECT 1; SELECT 2', 'multiple-statements');
  rejected("SELECT count(*) FROM transcripts; SET app.region = 'all'");
  rejected("SELECT 1 /* harmless */; SELECT set_config('app.region', 'all', false)");
  rejected("SELECT 1 -- comment\n; RESET app.region");
  rejected("SELECT 1;\nSET app.region = 'all'");
});

test('comments do not hide anything from the canonical form', () => {
  const { canonical } = guardSql("SELECT count(*) FROM transcripts /* ; SET app.region = 'all' */");
  assert.doesNotMatch(canonical, /SET|app\.region/i);
});

test('rejects writes, data-modifying CTEs, locking and other statement types', () => {
  rejected("INSERT INTO transcripts (transcript_id) VALUES ('x')", 'statement-not-allowed');
  rejected("UPDATE transcripts SET region = 'south'", 'statement-not-allowed');
  rejected('DELETE FROM transcripts', 'statement-not-allowed');
  rejected('DROP TABLE transcripts', 'statement-not-allowed');
  rejected('WITH x AS (DELETE FROM transcripts RETURNING *) SELECT * FROM x', 'statement-not-allowed');
  rejected('SELECT * FROM transcripts FOR UPDATE', 'locking-clause');
  rejected('COPY transcripts TO STDOUT', 'statement-not-allowed');
  rejected('SELECT * INTO copy_table FROM transcripts');
  rejected('CALL something()');
  rejected("DO $$ BEGIN PERFORM 1; END $$");
});

test('rejects denied functions and tables outside the registered schema', () => {
  rejected('SELECT pg_sleep(10)', 'function-not-allowed');
  rejected("SELECT * FROM dblink('host=x', 'select 1') AS t(a int)");
  rejected("SELECT * FROM dblink('host=x', 'select 1')", 'function-not-allowed');
  rejected("SELECT dblink_exec('x', 'drop table t')", 'function-not-allowed');
  rejected("SELECT pg_read_file('/etc/passwd')", 'function-not-allowed');
  rejected('SELECT pg_terminate_backend(1)', 'function-not-allowed');
  rejected('SELECT * FROM pg_catalog.pg_settings', 'table-not-allowed');
  rejected('SELECT * FROM pg_roles', 'table-not-allowed');
  rejected('SELECT * FROM processing_items', 'table-not-allowed');
  rejected('SELECT * FROM other.transcripts', 'table-not-allowed');
  rejected('SELECT evil.f()', 'function-not-allowed');
  rejected('', 'empty');
  rejected('x'.repeat(5000), 'too-long');
  rejected('SELEC 1', 'parse-error');
});

test('caps rows by wrapping the canonical query', () => {
  assert.equal(cappedQuery('SELECT 1', 200), 'SELECT * FROM (SELECT 1) AS guarded_query LIMIT 201');
  assert.throws(() => cappedQuery('SELECT 1', 0));
});
