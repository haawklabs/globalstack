import assert from 'node:assert/strict';
import pg from 'pg';
import { safeRunFailure } from './run-failure.mjs';

// The container's temporary initialization server can accept Unix sockets before
// the published TCP endpoint exists. Probe the same endpoint as the bootstrap.
export async function waitForNativePostgres({ backend, deadline, observe = () => {} }) {
  assert.ok(typeof backend?.host === 'string' && backend.host.length > 0 && !backend.host.startsWith('/'));
  assert.ok(Number.isInteger(backend.port) && backend.port > 0 && backend.port <= 65535);
  assert.ok(Number.isFinite(deadline));
  let attempt = 0;
  for (;;) {
    const remaining = deadline - Date.now();
    assert.ok(remaining > 0, 'Native PostgreSQL TCP readiness deadline exhausted');
    const client = new pg.Client({ ...backend, database: 'documents',
      connectionTimeoutMillis: Math.min(1000, remaining), statement_timeout: Math.min(1000, remaining), query_timeout: Math.min(1000, remaining) });
    // Background connection failures must not terminate the runner process.
    client.on('error', () => {});
    let outcome;
    try {
      await client.connect();
      const queryRemaining = deadline - Date.now();
      assert.ok(queryRemaining > 0, 'Native PostgreSQL readiness connection exceeded its deadline');
      const result = await client.query({ text: 'SELECT current_database() AS database, inet_server_port() AS port',
        query_timeout: Math.min(1000, queryRemaining) });
      assert.ok(Date.now() < deadline, 'Native PostgreSQL readiness response arrived after its deadline');
      assert.equal(result.rows[0]?.database, 'documents'); assert.equal(result.rows[0]?.port, 5432);
      outcome = { ready: true, transport: 'tcp', database: 'documents', serverPort: 5432 };
    } catch (error) {
      outcome = { ready: false, failure: safeRunFailure(error, 'native-postgres-readiness'),
        ...(/^[0-9A-Z]{5}$/.test(error.code ?? '') ? { sqlState: error.code } : {}) };
      const startupFailure = ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', '57P01', '57P02', '57P03'].includes(error.code)
        || !error.code && /Connection terminated unexpectedly|Connection terminated|timeout exceeded when trying to connect|Connection timeout|Query read timeout/.test(error.message ?? '');
      if (!startupFailure) { await observe({ attempt: ++attempt, ...outcome }); throw error; }
    } finally { await client.end(); }
    await observe({ attempt: ++attempt, ...outcome });
    if (outcome.ready) return outcome;
    assert.ok(Date.now() < deadline, 'Native PostgreSQL TCP readiness deadline exhausted');
    await new Promise(done => setTimeout(done, Math.min(200, deadline - Date.now())));
  }
}
