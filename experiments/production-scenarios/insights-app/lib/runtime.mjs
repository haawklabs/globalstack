import { readFile } from 'node:fs/promises';
import { ManagedIdentityCredential } from '@azure/identity';
import pg from 'pg';

export const env = name => { const value = process.env[name]; if (!value) throw new Error(`${name} is required`); return value; };
export const numberSetting = (name, fallback) => { const value = Number(process.env[name] ?? fallback); if (!Number.isFinite(value)) throw new Error(`${name} must be a number`); return value; };

export const credential = () => new ManagedIdentityCredential({ clientId: process.env.AZURE_CLIENT_ID });
export const bearer = (identity, scope) => async () => ({ authorization: `Bearer ${(await identity.getToken(scope)).token}` });
// `*_HOST` is set only when the endpoint is a local address that routes by Azure host name.
export const endpoint = (identity, prefix, scope, timeoutMs) => ({ url: env(`${prefix}_ENDPOINT`), host: process.env[`${prefix}_HOST`],
  headers: bearer(identity, scope), timeoutMs });

// Entra-only PostgreSQL: the password is a fresh access token for the workload identity.
export async function databasePool(identity, { max = 4, statementTimeoutMs = 15000 } = {}) {
  const ca = process.env.PGSSLROOTCERT ? await readFile(process.env.PGSSLROOTCERT, 'utf8') : undefined;
  const pool = new pg.Pool({ host: env('DB_HOST'), database: env('DB_NAME'), user: env('DB_USER'), port: Number(process.env.DB_PORT ?? 5432),
    password: async () => (await identity.getToken('https://ossrdbms-aad.database.windows.net/.default')).token,
    ssl: process.env.DB_SSL === 'disable' ? false : { rejectUnauthorized: true, ...(ca ? { ca } : {}) },
    max, connectionTimeoutMillis: 8000, statement_timeout: statementTimeoutMs, idle_in_transaction_session_timeout: 15000 });
  pool.on('error', () => console.error(JSON.stringify({ event: 'database.idle-connection-error' })));
  return pool;
}
