import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID, X509Certificate } from 'node:crypto';
import { registerHooks } from 'node:module';
import { duplexPair } from 'node:stream';
import { SignJWT } from 'jose';
import { Client } from 'pg';
import { selfSignedCertificate } from './entra-fixture.mjs';
import { backendUnreachable, createPostgresWireGateway } from '../../azure-data-plane/src/postgres-wire-gateway.mjs';

test('the PostgreSQL gateway tells an unreachable server from a rejected login', () => {
  for (const error of [Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), new Error('timeout expired'),
    new Error('Connection terminated unexpectedly'), Object.assign(new Error('the database system is shutting down'), { code: '57P03' })]) {
    assert.equal(backendUnreachable(error), true, error.message);
  }
  assert.equal(backendUnreachable(Object.assign(new Error('password authentication failed'), { code: '28P01' })), false);
  assert.equal(backendUnreachable(new Error('Unexpected audience')), false);
});

test('a missing PostgreSQL driver drops an authenticated connection without a login error', async t => {
  const { der, privateKey } = selfSignedCertificate('localhost');
  const cert = new X509Certificate(der);
  const tls = { cert: cert.toString(), key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
  const trust = { issuer: 'local', tenantId: randomUUID(), jwks: { keys: [cert.publicKey.export({ format: 'jwk' })] } };
  const password = await new SignJWT({ tid: trust.tenantId, oid: randomUUID() }).setProtectedHeader({ alg: 'RS256' })
    .setIssuer(trust.issuer).setAudience('https://ossrdbms-aad.database.windows.net').sign(privateKey);
  const outcomes = [];
  const server = createPostgresWireGateway({ tls, trust, observe: event => outcomes.push(event.outcome),
    resolveConnection: () => ({ host: 'localhost', port: 5432, user: 'worker', database: 'app' }) });
  const hook = registerHooks({ resolve(name, context, next) {
    if (name === 'pg') throw Object.assign(new Error('Driver unavailable'), { code: 'ERR_MODULE_NOT_FOUND' });
    return next(name, context);
  } });
  t.after(() => hook.deregister());

  const [raw, stream] = duplexPair();
  raw.setTimeout = raw.setNoDelay = stream.setNoDelay = () => {};
  stream.connect = () => queueMicrotask(() => stream.emit('connect'));
  raw.on('close', () => stream.destroy());
  server.emit('connection', raw);
  const client = new Client({ stream, user: 'worker', database: 'app', password, ssl: { ca: tls.cert }, connectionTimeoutMillis: 3000 });
  await assert.rejects(client.connect(), /Connection terminated/);
  assert.deepEqual(outcomes, ['backend-unreachable']);
});
