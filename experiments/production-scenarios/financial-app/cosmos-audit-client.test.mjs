import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createCosmosAuditClient } from './cosmos-audit-client.mjs';

const record = { id: 'request-1', tenantId: 'tenant-alpha', schemaVersion: 1, result: { value: '49' } };
async function fixture(t, { createStatus = 201, readStatus = 200, changed = false, redirect = false, stalled = false } = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    calls.push({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    if (stalled) return;
    if (redirect) { res.writeHead(302, { location: 'http://127.0.0.1:1/steal' }); res.end('{}'); return; }
    res.writeHead(req.method === 'POST' ? createStatus : readStatus,
      { 'content-type': 'application/json', ...(req.method === 'POST' ? { 'x-ms-session-token': '0:-1#1' } : {}) });
    res.end(JSON.stringify(req.method === 'POST' ? record : { ...record,
      ...(changed ? { tenantId: 'tenant-beta' } : {}), _etag: 'etag', _ts: 1 }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const config = { account: 'pilotaudit', database: 'research', container: 'audits', authorizedTenant: 'tenant-alpha',
    origin: `http://127.0.0.1:${server.address().port}/`, credential: { async getToken(scope) {
      assert.equal(scope, 'https://cosmos.azure.com/.default'); return { token: 'synthetic-token' };
    } } };
  return { client: createCosmosAuditClient(config), config, calls };
}
for (const status of [201, 409]) test(`audit HTTP ${status} requires a matching partition point read`, async t => {
  const f = await fixture(t, { createStatus: status });
  const ack = await f.client.create(record);
  assert.equal(ack.id, record.id);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].path, '/dbs/research/colls/audits/docs/request-1');
  assert.equal(f.calls[1].headers['x-ms-documentdb-partitionkey'], '["tenant-alpha"]');
  assert.equal(f.calls[1].headers['x-ms-session-token'], '0:-1#1');
  assert.equal(decodeURIComponent(f.calls[0].headers.authorization), 'type=aad&ver=1.0&sig=synthetic-token');
  assert.equal(f.calls[0].headers['x-ms-documentdb-is-upsert'], undefined);
});
for (const [name, options] of [['changed committed record', { changed: true }], ['read missing', { readStatus: 404 }],
  ['create denied', { createStatus: 403 }], ['database unavailable', { createStatus: 503 }], ['redirect', { redirect: true }]]) {
  test(`audit transport rejects ${name}`, async t => {
    const f = await fixture(t, options); await assert.rejects(f.client.create(record));
    if (options.redirect) assert.equal(f.calls.length, 1);
  });
}
test('audit tenant override is rejected before transport', async t => {
  const f = await fixture(t);
  await assert.rejects(f.client.create({ ...record, tenantId: 'tenant-beta' }), /authorized partition/);
  assert.equal(f.calls.length, 0);
});
test('audit credential and HTTP waits share a bounded deadline', async t => {
  const f = await fixture(t, { stalled: true });
  await assert.rejects(f.client.create(record, { deadline: Date.now() + 50 }));
  const client = createCosmosAuditClient({ ...f.config, credential: { getToken() { return new Promise(() => {}); } } });
  await assert.rejects(client.create(record, { deadline: Date.now() + 50 }), /credential deadline/);
});
test('audit endpoint configuration rejects remote plaintext and alternate hosts', () => {
  for (const origin of ['http://example.com/', 'https://evil.example/', 'http://127.0.0.1:80/path', 'https://user:pass@pilotaudit.documents.azure.com/']) {
    assert.throws(() => createCosmosAuditClient({ account: 'pilotaudit', database: 'research', container: 'audits', authorizedTenant: 'tenant-alpha', origin }));
  }
});

test('caller mutation cannot change the validated point-read path', async t => {
  const f = await fixture(t);
  const mutable = structuredClone(record);
  const client = createCosmosAuditClient({ ...f.config, credential: { async getToken() {
    mutable.id = 'other/path'; return { token: 'synthetic-token' };
  } } });
  const ack = await client.create(mutable);
  assert.equal(ack.id, 'request-1');
  assert.equal(f.calls[1].path, '/dbs/research/colls/audits/docs/request-1');
});
