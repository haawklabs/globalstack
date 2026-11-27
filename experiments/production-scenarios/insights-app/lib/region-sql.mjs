import { regionRoles } from '../copilot/auth.mjs';
import { cappedQuery, guardSql } from './sql-guard.mjs';

export class QueryError extends Error {
  constructor(status, code, sqlState, message) { super(message ?? code); Object.assign(this, { status, code, sqlState }); }
}

const clean = value => value === null || value === undefined || value === '';

// Runs work in a read-only transaction with the caller's region applied transaction-locally. The region
// is checked on checkout and after the transaction; a connection that still carries one is destroyed.
export async function withRegion(pool, region, work, { statementTimeoutMs = 3000, readOnly = true } = {}) {
  if (!regionRoles.includes(region)) throw new QueryError(403, 'region-not-authorized');
  if (!Number.isInteger(statementTimeoutMs) || statementTimeoutMs < 100 || statementTimeoutMs > 60000) throw new Error('Invalid statement timeout');
  const client = await pool.connect();
  let leaked = false;
  try {
    const before = (await client.query("SELECT current_setting('app.region', true) AS region")).rows[0]?.region;
    if (!clean(before)) { leaked = true; throw new QueryError(500, 'region-context-leaked'); }
    await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
    try {
      await client.query("SELECT set_config('app.region', $1, true)", [region]);
      await client.query(`SET LOCAL statement_timeout = ${statementTimeoutMs}`);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      const after = (await client.query("SELECT current_setting('app.region', true) AS region").catch(() => ({ rows: [{ region: 'unknown' }] }))).rows[0]?.region;
      if (!clean(after)) leaked = true;
    }
  } finally {
    client.release(leaked ? new Error('region context survived the transaction') : undefined);
  }
}

const sqlStateErrors = { '57014': [504, 'statement-timeout'], '42501': [403, 'permission-denied'], '25006': [403, 'read-only-transaction'],
  '42703': [400, 'undefined-column'], '42P01': [400, 'undefined-table'], '22000': [400, 'data-exception'], '42883': [400, 'undefined-function'] };
export function mapDatabaseError(error) {
  if (error instanceof QueryError) return error;
  const known = sqlStateErrors[error.code];
  if (known) return new QueryError(known[0], known[1], error.code, String(error.message).slice(0, 200));
  // Connection, operator-intervention and resource classes mean the server is unreachable, not that the query is wrong.
  if (/^(08|53|57P|58)/.test(error.code ?? '')) return new QueryError(503, 'database-unavailable', error.code, 'The database is unavailable.');
  // Node system error codes such as EPIPE are five capitals too; a SQLSTATE always contains a digit.
  if (/^(?=.*\d)[0-9A-Z]{5}$/.test(error.code ?? '')) return new QueryError(400, 'query-failed', error.code, String(error.message).slice(0, 200));
  return new QueryError(503, 'database-unavailable', undefined, 'The database is unavailable.');
}

// Guard, cap and run one SELECT under the caller's region; the response names what was executed.
export async function executeGuarded(pool, { sql, region, rowCap, statementTimeoutMs }) {
  const guarded = guardSql(sql);
  const executed = cappedQuery(guarded.canonical, rowCap);
  try {
    return await withRegion(pool, region, async client => {
      const context = (await client.query("SELECT current_setting('transaction_read_only') AS read_only, current_setting('app.region', true) AS region")).rows[0];
      const result = await client.query({ text: executed, rowMode: 'object' });
      const truncated = result.rows.length > rowCap;
      const rows = truncated ? result.rows.slice(0, rowCap) : result.rows;
      return { sql: guarded.canonical, executedSql: executed, rowCount: rows.length, truncated, rows,
        transaction: { readOnly: context.read_only === 'on', region: context.region } };
    }, { statementTimeoutMs });
  } catch (error) { throw mapDatabaseError(error); }
}
