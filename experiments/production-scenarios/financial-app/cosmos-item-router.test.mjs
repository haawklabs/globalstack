import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAuditRouterFixture, accountId } from './cosmos-audit-fixture.mjs';

test('Cosmos item HTTP verifies signed identity, data-role scope and live revocation', async t => {
  let writes = 0;
  const body = { id: 'request-1', tenantId: 'tenant-alpha' };
  const f = await createAuditRouterFixture(t, {
    async create(_key, value) { writes++; return { created: writes === 1, body: value }; },
    async read(key) { return key.partition === 'tenant-alpha' ? body : null; },
  });
  assert.equal((await f.request('POST', '', body)).status, 201);
  assert.equal((await f.request('POST', '', body)).status, 409);
  assert.equal((await f.request('GET', '/request-1')).status, 200);
  assert.equal((await f.request('GET', '/request-1', undefined, { 'x-ms-documentdb-partitionkey': '["tenant-beta"]' })).status, 404);
  assert.equal((await f.request('POST', '', body, { authorization: 'Bearer fake' })).status, 401);
  assert.equal((await f.request('POST', '', body, { 'x-ms-documentdb-isquery': 'true' })).status, 501);
  assert.equal((await f.request('POST', '', { ...body, tenantId: 'tenant-beta' })).status, 400);
  f.resources.get(f.assignmentId.toLowerCase()).properties.scope = `${accountId}/dbs/other`;
  assert.equal((await f.request('POST', '', body)).status, 403);
  f.resources.delete(f.assignmentId.toLowerCase());
  assert.equal((await f.request('GET', '/request-1')).status, 403);
  assert.equal(writes, 2);
});
test('Cosmos item HTTP fails closed without trust or durable backend', async t => {
  const f = await createAuditRouterFixture(t, undefined);
  assert.equal((await f.request('POST', '', { id: 'request-1', tenantId: 'tenant-alpha' })).status, 503);
});

async function openPartial(fixture, onStarted) {
  const { request } = await import('node:http');
  const body = JSON.stringify({ id: 'partial-request', tenantId: 'tenant-alpha' });
  return new Promise((resolve, reject) => {
    const req = request(`${fixture.origin}dbs/research/colls/audits/docs`, { method: 'POST',
      headers: { host: 'auditpilot.documents.azure.com',
        authorization: encodeURIComponent(`type=aad&ver=1.0&sig=${fixture.token}`),
        'x-ms-date': new Date().toUTCString(), 'x-ms-version': '2018-12-31',
        'x-ms-documentdb-partitionkey': '["tenant-alpha"]', 'content-length': Buffer.byteLength(body) } }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject); req.write(body.slice(0, 1));
    onStarted(req, body.slice(1));
  });
}

test('a role revoked during an incomplete body denies the write', async t => {
  let writes = 0;
  const f = await createAuditRouterFixture(t, { async create() { writes++; return { created: true }; } });
  const result = await openPartial(f, (req, rest) => {
    setTimeout(() => { f.resources.delete(f.assignmentId.toLowerCase()); req.end(rest); }, 100);
  });
  assert.equal(result, 403);
  assert.equal(writes, 0);
});
test('container deletion during an incomplete body denies the write', async t => {
  let writes = 0;
  const f = await createAuditRouterFixture(t, { async create() { writes++; return { created: true }; } });
  const result = await openPartial(f, (req, rest) => {
    setTimeout(() => { f.resources.delete(`${accountId}/sqlDatabases/research/containers/audits`.toLowerCase()); req.end(rest); }, 100);
  });
  assert.equal(result, 409);
  assert.equal(writes, 0);
});
test('periodic body bytes cannot extend the absolute deadline', async t => {
  let writes = 0, interval;
  const f = await createAuditRouterFixture(t, { async create() { writes++; return { created: true }; } }, { bodyTimeoutMs: 100 });
  try {
    await assert.rejects(openPartial(f, (req, rest) => {
      let index = 0;
      interval = setInterval(() => { if (index < rest.length) req.write(rest[index++]); }, 20);
    }));
    assert.equal(writes, 0);
  } finally { clearInterval(interval); }
});
test('stalled backend reads cannot hold the request open indefinitely', async t => {
  const f = await createAuditRouterFixture(t, { read() { return new Promise(() => {}); } }, { operationTimeoutMs: 50 });
  assert.equal((await f.request('GET', '/request-1')).status, 503);
});

test('unconfigured trust denies even a correctly signed fixture token', async t => {
  let writes = 0;
  const f = await createAuditRouterFixture(t, { async create() { writes++; } }, { trusts: [] });
  assert.equal((await f.request('POST', '', { id: 'request-1', tenantId: 'tenant-alpha' })).status, 401);
  assert.equal(writes, 0);
});
test('reader grants cannot create items and unsupported conditions never grant access', async t => {
  let writes = 0;
  const f = await createAuditRouterFixture(t, { async create() { writes++; }, async read() { return { id: 'request-1' }; } });
  const role = f.resources.get(f.assignmentId.toLowerCase()).properties;
  role.roleDefinitionId = `${accountId}/sqlRoleDefinitions/00000000-0000-0000-0000-000000000001`;
  assert.equal((await f.request('GET', '/request-1')).status, 200);
  assert.equal((await f.request('POST', '', { id: 'request-1', tenantId: 'tenant-alpha' })).status, 403);
  role.condition = 'unsupported';
  assert.equal((await f.request('GET', '/request-1')).status, 403);
  assert.equal(writes, 0);
});

test('malformed credentials and requests never reach item storage', async t => {
  let operations = 0;
  const f = await createAuditRouterFixture(t, { create() { operations++; }, read() { operations++; } });
  for (const authorization of ['', 'Bearer invalid']) {
    for (const [headers, status] of [
      [{ 'x-ms-version': 'unsupported' }, 400],
      [{ 'x-ms-documentdb-partitionkey': '[1,2]' }, 400],
      [{ 'x-ms-documentdb-is-upsert': 'maybe' }, 501],
    ]) assert.equal((await f.request('POST', '', { id: 'request-1', tenantId: 'tenant-alpha' },
      { ...headers, authorization })).status, status);
    assert.equal((await f.request('POST', '', { id: 'request-1', tenantId: 'tenant-alpha' }, { authorization })).status, 401);
  }
  f.resources.delete(f.assignmentId.toLowerCase());
  assert.equal((await f.request('POST', '', { id: 'request-1', tenantId: 'tenant-alpha' })).status, 403);
  assert.equal(operations, 0);
});

test('single-partition queries page with continuation tokens', async t => {
  const stored = Array.from({ length: 5 }, (_, i) => ({ id: `request-${i}`, tenantId: 'tenant-alpha', outcome: i % 2 ? 'abstained' : 'answered' }));
  const f = await createAuditRouterFixture(t, { async listPartition(key) { return key.partition === 'tenant-alpha' ? stored : []; } });
  const query = (body, headers = {}) => f.request('POST', '', body, { 'x-ms-documentdb-isquery': 'True', 'content-type': 'application/query+json', ...headers });
  const first = await query({ query: 'SELECT * FROM c WHERE c.outcome = @o', parameters: [{ name: '@o', value: 'answered' }] }, { 'x-ms-max-item-count': '2' });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.Documents.map(item => item.id), ['request-0', 'request-2']);
  const next = await query({ query: 'SELECT * FROM c WHERE c.outcome = @o', parameters: [{ name: '@o', value: 'answered' }] },
    { 'x-ms-max-item-count': '2', 'x-ms-continuation': first.headers['x-ms-continuation'] });
  assert.deepEqual(next.body.Documents.map(item => item.id), ['request-4']); assert.equal(next.headers['x-ms-continuation'], undefined);
  assert.deepEqual((await query({ query: 'SELECT VALUE COUNT(1) FROM c' })).body.Documents, [5]);
  assert.equal((await query({ query: 'SELECT c.id FROM c JOIN t IN c.tags' })).status, 501);
});

