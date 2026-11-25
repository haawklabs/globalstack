import assert from 'node:assert/strict';
import pg from 'pg';
import { driftStatements, schemaStatements, securityStatements } from '../lib/repository.mjs';
import { credential, env } from '../lib/runtime.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// Creates the Entra database principals, schema, row-level security and grants; with MODE=drift or
// MODE=repair it renames a column for the schema-drift fault. Runs as the server's Entra administrator.
export async function bootstrapInsights({ adminPool, databasePool, writer, writerObjectId, reader, readerObjectId, database, mode = 'bootstrap', observe = () => {} }) {
  assert.ok(['bootstrap', 'drift', 'repair'].includes(mode));
  const step = async (phase, work) => {
    try { const result = await work(); observe({ phase, state: 'succeeded' }); return result; }
    catch (error) { observe({ phase, state: 'failed', sqlState: /^[0-9A-Z]{5}$/.test(error.code ?? '') ? error.code : undefined }); throw error; }
  };
  if (mode !== 'bootstrap') {
    for (const statement of driftStatements[mode]) await step(`schema-${mode}`, () => databasePool.query(statement));
    return { mode };
  }
  const existing = (await step('principal-inventory', () => adminPool.query('SELECT * FROM pg_catalog.pgaadauth_list_principals(false)'))).rows;
  for (const [name, objectId] of [[writer, writerObjectId], [reader, readerObjectId]]) {
    assert.match(objectId, uuid);
    const present = existing.find(row => row.rolename === name);
    if (present) {
      assert.equal(String(present.objectid).toLowerCase(), objectId.toLowerCase(), 'Existing role maps to another identity');
      assert.equal(Number(present.isadmin), 0, 'Workload role must not be an administrator');
    } else {
      await step(`principal-${name}`, () => adminPool.query('SELECT * FROM pg_catalog.pgaadauth_create_principal_with_oid($1, $2, $3, $4, $5)', [name, objectId, 'service', false, false]));
    }
  }
  const client = await databasePool.connect();
  try {
    await client.query('BEGIN');
    for (const statement of schemaStatements) await step('schema', () => client.query(statement));
    for (const statement of securityStatements({ writer, reader, database })) await step('security', () => client.query(statement));
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; } finally { client.release(); }
  return { mode, principals: [writer, reader] };
}

if (process.argv[1]?.endsWith('bootstrap.mjs')) {
  const identity = credential();
  const options = database => ({ host: env('DB_HOST'), database, user: env('DB_USER'), port: Number(process.env.DB_PORT ?? 5432),
    password: async () => (await identity.getToken('https://ossrdbms-aad.database.windows.net/.default')).token,
    ssl: process.env.DB_SSL === 'disable' ? false : { rejectUnauthorized: true }, max: 1, connectionTimeoutMillis: 15000, statement_timeout: 60000 });
  const adminPool = new pg.Pool(options('postgres')), databasePool = new pg.Pool(options(env('DB_NAME')));
  try {
    const result = await bootstrapInsights({ adminPool, databasePool, database: env('DB_NAME'), mode: process.env.MODE ?? 'bootstrap',
      writer: env('WRITER_ROLE'), writerObjectId: env('WRITER_OBJECT_ID'), reader: env('READER_ROLE'), readerObjectId: env('READER_OBJECT_ID'),
      observe: event => console.log(JSON.stringify({ event: 'bootstrap', ...event })) });
    console.log(JSON.stringify({ event: 'bootstrap.completed', ...result }));
  } catch (error) {
    console.log(JSON.stringify({ event: 'bootstrap.failed', sqlState: /^[0-9A-Z]{5}$/.test(error.code ?? '') ? error.code : null, message: String(error.message).slice(0, 200) }));
    process.exitCode = 1;
  } finally { await Promise.allSettled([adminPool.end(), databasePool.end()]); }
}
