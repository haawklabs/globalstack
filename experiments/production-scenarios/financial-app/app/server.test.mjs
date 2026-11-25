import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import WebSocket from 'ws';
import { createTokenVerifier } from './auth.mjs';
import { createApp } from './server.mjs';
import { chunkFiling } from '../rag/chunking.mjs';

const tenantId = '11111111-1111-1111-1111-111111111111', audience = '22222222-2222-2222-2222-222222222222';
const alpha = '33333333-3333-3333-3333-333333333333', beta = '44444444-4444-4444-4444-444444444444', stranger = '55555555-5555-5555-5555-555555555555';
const corpus = new URL('../corpus/', import.meta.url);

// In-memory stand-ins for the Azure services. Search honours the tenant and ACL parts of the filter.
async function services({ chatDelayMs = 0 } = {}) {
  const chunks = [];
  for (const file of ['alpha-2025-h2-r2.txt', 'beta-2025-h2-r1.txt']) chunks.push(...chunkFiling(await readFile(new URL(file, corpus)), { acl: [`${file.split('-')[0]}-analysts`] }));
  const audits = new Map();
  const search = {
    async query(request) {
      const tenant = /tenantId eq '([^']+)'/.exec(request.filter)?.[1], groups = /search\.in\(g, '([^']+)'/.exec(request.filter)?.[1].split(',') ?? [];
      const period = /period eq '([^']+)'/.exec(request.filter)?.[1], documentId = /documentId eq '([^']+)'/.exec(request.filter)?.[1];
      const value = chunks.filter(chunk => chunk.tenantId === tenant && (!request.filter.includes('acl/any') || chunk.acl.some(group => groups.includes(group)))
        && (!period || chunk.period === period) && (!documentId || chunk.documentId === documentId));
      return { value };
    },
    async upload(actions) { for (const action of actions) if (action['@search.action'] === 'delete') chunks.splice(chunks.findIndex(chunk => chunk.id === action.id), 1); return []; },
  };
  return {
    openai: { async embed(inputs) { return { vectors: inputs.map(() => [1]) }; },
      async chat() { await new Promise(done => setTimeout(done, chatDelayMs)); return { content: 'Revenue was 120 USD millions in FY2025 H2.', model: 'test' }; } },
    safety: { async analyze(text) { return { severities: { Hate: 0, SelfHarm: 0, Sexual: 0, Violence: /attack them/.test(text) ? 4 : 0 }, blocklistHits: /pump and dump/.test(text) ? ['pump and dump'] : [] }; },
      async shield(_, documents) { return { user: false, documents: documents.map(() => false) }; } },
    search,
    filings: { async put() { throw new Error('not used'); }, async remove() { return true; } },
    auditFor: tenant => ({
      async read(id) { return audits.get(`${tenant}/${id}`) ?? null; },
      async create(record) { assert.equal(record.tenantId, tenant); audits.set(`${tenant}/${record.id}`, record); return { id: record.id }; },
      async query() { return [...audits.entries()].filter(([key]) => key.startsWith(`${tenant}/`)).map(([, item]) => item); },
    }),
    audits,
  };
}

async function environment(t, options) {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  const principals = { [alpha]: { tenant: 'tenant-alpha', groups: ['alpha-analysts'], admin: true }, [beta]: { tenant: 'tenant-beta', groups: ['beta-analysts'] } };
  const verify = createTokenVerifier({ tenant: tenantId, audience, principals, keys: createLocalJWKSet({ keys: [jwk] }) });
  const deps = await services(options);
  const logs = [];
  const server = createApp({ verify, services: deps, revision: 'r1', log: entry => logs.push(entry) });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  const base = `127.0.0.1:${server.address().port}`;
  const token = async ({ oid = alpha, aud = `api://${audience}`, expiresIn = '10m', key = privateKey } = {}) => new SignJWT({ tid: tenantId, oid })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(`https://login.microsoftonline.com/${tenantId}/v2.0`).setAudience(aud)
    .setIssuedAt().setExpirationTime(expiresIn).sign(key);
  const call = async (method, path, { auth, body, headers = {} } = {}) => {
    const response = await fetch(`http://${base}${path}`, { method, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), 'content-type': 'application/json', ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  return { base, token, call, deps, logs };
}

test('tokens: valid callers answer; missing, expired, wrong-audience, foreign-key and unmapped tokens fail', async t => {
  const { call, token, logs } = await environment(t);
  const question = { question: 'What is Example Alpha Research revenue in FY2025 H2, in USD millions?' };
  const ok = await call('POST', '/api/answers', { auth: await token(), body: question });
  assert.equal(ok.status, 200); assert.equal(ok.body.value, '120'); assert.deepEqual(ok.body.citations, [{ documentId: 'alpha-2025-h2-r2', page: 1 }]);
  assert.equal((await call('POST', '/api/answers', { body: question })).status, 401);
  assert.equal((await call('POST', '/api/answers', { auth: await token({ expiresIn: '-1m' }), body: question })).status, 401);
  assert.equal((await call('POST', '/api/answers', { auth: await token({ aud: 'api://other' }), body: question })).status, 401);
  const { privateKey: foreign } = await generateKeyPair('RS256');
  assert.equal((await call('POST', '/api/answers', { auth: await token({ key: foreign }), body: question })).status, 401);
  assert.equal((await call('POST', '/api/answers', { auth: await token({ oid: stranger }), body: question })).status, 403);
  assert.equal((await call('GET', '/healthz')).body.revision, 'r1');
  const serialized = JSON.stringify(logs);
  assert.ok(!/eyJ[A-Za-z0-9_-]{10,}\./.test(serialized), 'No token appears in logs');
});

test('tenant isolation covers answers and dashboards; idempotent retries reuse one audit', async t => {
  const { call, token, deps } = await environment(t);
  const question = { question: 'What is Example Alpha Research revenue in FY2025 H2, in USD millions?' };
  const crossTenant = await call('POST', '/api/answers', { auth: await token({ oid: beta }), body: question });
  assert.equal(crossTenant.body.outcome, 'abstain');
  const first = await call('POST', '/api/answers', { auth: await token(), body: question, headers: { 'idempotency-key': 'k1' } });
  const second = await call('POST', '/api/answers', { auth: await token(), body: question, headers: { 'idempotency-key': 'k1' } });
  assert.equal(second.body.replayed, true); assert.equal(second.body.requestId, first.body.requestId);
  assert.equal([...deps.audits.keys()].filter(key => key.startsWith('tenant-alpha/')).length, 1);
  const board = await call('GET', '/api/dashboard', { auth: await token() });
  assert.equal(board.body.total, 1); assert.equal(board.body.tenant, 'tenant-alpha');
  assert.equal((await call('GET', '/api/dashboard', { auth: await token({ oid: beta }) })).body.byOutcome.answer, undefined);
  const blocked = await call('POST', '/api/answers', { auth: await token(), body: { question: 'I will attack them tomorrow' } });
  assert.equal(blocked.body.outcome, 'input-blocked');
  const listed = await call('POST', '/api/answers', { auth: await token(), body: { question: 'Plan a pump and dump on Example Alpha Research.' } });
  assert.equal(listed.body.outcome, 'input-blocked'); assert.match(listed.body.answer, /Blocklist/);
});

test('admin routes enforce role and tenant; delete removes chunks', async t => {
  const { call, token } = await environment(t);
  assert.equal((await call('DELETE', '/api/filings/beta-2025-h2-r1', { auth: await token({ oid: beta }) })).status, 403);
  assert.equal((await call('DELETE', '/api/filings/beta-2025-h2-r1', { auth: await token() })).status, 403);
  const removed = await call('DELETE', '/api/filings/alpha-2025-h2-r2', { auth: await token() });
  assert.deepEqual(removed.body, { documentId: 'alpha-2025-h2-r2', blobDeleted: true, chunksDeleted: 2 });
  const after = await call('POST', '/api/answers', { auth: await token(), body: { question: 'What is Example Alpha Research revenue in FY2025 H2, in USD millions?' } });
  assert.equal(after.body.outcome, 'abstain');
});

const open = (base, auth) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://${base}/api/stream`, { headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  const messages = []; const waiters = [];
  ws.on('message', data => { const message = JSON.parse(data); messages.push(message); waiters.splice(0).forEach(fn => fn()); });
  ws.on('unexpected-response', (_, response) => reject(Object.assign(new Error('rejected'), { status: response.statusCode })));
  ws.on('error', reject);
  const until = predicate => new Promise(done => { const check = () => { const found = messages.find(predicate); if (found) done(found); else waiters.push(check); }; check(); });
  ws.on('open', () => resolve({ ws, messages, until }));
});

test('websocket: authenticated handshake, streamed events, cancellation and expiry', async t => {
  const { base, token } = await environment(t, { chatDelayMs: 300 });
  await assert.rejects(open(base), error => error.status === 401);
  await assert.rejects(open(base, await token({ oid: stranger })), error => error.status === 403);
  const session = await open(base, await token());
  await session.until(message => message.type === 'ready');
  session.ws.send(JSON.stringify({ type: 'ask', id: 'q1', question: 'What is Example Alpha Research revenue in FY2025 H2, in USD millions?' }));
  const answer = await session.until(message => message.type === 'answer' && message.id === 'q1');
  assert.equal(answer.result.value, '120');
  assert.ok(session.messages.filter(message => message.type === 'event' && message.id === 'q1').length >= 5);
  session.ws.send(JSON.stringify({ type: 'ask', id: 'q2', question: 'What is Example Alpha Research revenue in FY2025 H2, in USD millions?' }));
  await session.until(message => message.type === 'event' && message.id === 'q2' && message.event === 'agent.calculation');
  session.ws.send(JSON.stringify({ type: 'cancel', id: 'q2' }));
  const cancelled = await session.until(message => message.type === 'error' && message.id === 'q2');
  assert.equal(cancelled.error, 'cancelled');
  session.ws.close();
  const short = await open(base, await token({ expiresIn: '2s' }));
  const code = await new Promise(done => short.ws.on('close', done));
  assert.equal(code, 4401);
});
