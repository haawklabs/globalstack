import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { capturedProviderValidation } from '../../azure-control-plane/src/provider-validation.mjs';
import { createCosmosItemHandler } from '../../azure-data-plane/src/cosmos-item-router.mjs';
import { compileQuery, runQuery } from '../../azure-data-plane/src/cosmos-query.mjs';

const memoryContainer = {
  vectorEmbeddingPolicy: { vectorEmbeddings: [{ path: '/embedding', dataType: 'float32', dimensions: 3, distanceFunction: 'cosine' }] },
  fullTextPolicy: { defaultLanguage: 'en-US', fullTextPaths: [{ path: '/text', language: 'en-US' }] },
  indexingPolicy: { vectorIndexes: [{ path: '/embedding', type: 'quantizedFlat' }], fullTextIndexes: [{ path: '/text' }] },
};
const items = [
  { id: 'refund', customerId: 'c1', text: 'Customer asked for a refund on the blue kettle', embedding: [1, 0, 0] },
  { id: 'address', customerId: 'c1', text: 'Customer changed the delivery address', embedding: [0, 1, 0] },
  { id: 'kettle', customerId: 'c1', text: 'Kettle arrived broken, kettle replaced', embedding: [0.7, 0.7, 0] },
  { id: 'novector', customerId: 'c1', text: 'No embedding stored for this refund note' },
];
const run = (query, parameters = [], container = memoryContainer) => runQuery(compileQuery({ query, parameters }), items, container);

test('VectorDistance projects scores and orders most similar first for each distance function', () => {
  const rows = run('SELECT TOP 2 c.id, VectorDistance(c.embedding, @v) AS SimilarityScore FROM c ORDER BY VectorDistance(c.embedding, @v)', [{ name: '@v', value: [1, 0, 0] }]);
  assert.deepEqual(rows.map(row => row.id), ['refund', 'kettle']);
  assert.equal(rows[0].SimilarityScore, 1);
  assert.ok(Math.abs(rows[1].SimilarityScore - Math.SQRT1_2) < 1e-9);
  const euclidean = run("SELECT VALUE c.id FROM c ORDER BY VectorDistance(c.embedding, [0, 1, 0], false, {distanceFunction: 'euclidean'})");
  assert.deepEqual(euclidean, ['address', 'kettle', 'refund']);
  const dot = run("SELECT TOP 1 VALUE c.id FROM c ORDER BY VectorDistance(c.embedding, [0.5, 0.5, 0], false, {distanceFunction: 'dotproduct'})");
  assert.deepEqual(dot, ['kettle']);
});

test('a query vector with the wrong dimensions is rejected against the embedding policy', () => {
  assert.throws(() => run('SELECT TOP 1 c.id FROM c ORDER BY VectorDistance(c.embedding, @v)', [{ name: '@v', value: [1, 0] }]),
    error => error.status === 400 && /2 dimensions/.test(error.message));
  // Without a policy for the path, mismatched vectors simply produce no score.
  assert.deepEqual(run('SELECT TOP 1 c.id FROM c ORDER BY VectorDistance(c.embedding, [1, 0])', [], {}), []);
});

test('full-text predicates, BM25 ranking and RRF hybrid ranking', () => {
  assert.deepEqual(run("SELECT VALUE c.id FROM c WHERE FullTextContains(c.text, 'refund')"), ['refund', 'novector']);
  assert.deepEqual(run("SELECT VALUE c.id FROM c WHERE FullTextContainsAll(c.text, 'kettle', 'blue')"), ['refund']);
  assert.deepEqual(run("SELECT VALUE c.id FROM c WHERE FullTextContainsAny(c.text, 'address', 'broken')"), ['address', 'kettle']);
  assert.deepEqual(run("SELECT TOP 1 VALUE c.id FROM c ORDER BY RANK FullTextScore(c.text, 'kettle')"), ['kettle']);
  const hybrid = run("SELECT TOP 3 c.id FROM c ORDER BY RANK RRF(VectorDistance(c.embedding, @v), FullTextScore(c.text, 'refund'))",
    [{ name: '@v', value: [1, 0, 0] }]);
  assert.equal(hybrid[0].id, 'refund');
  assert.ok(hybrid.some(row => row.id === 'novector'), 'text-only matches still rank');
  const weighted = run("SELECT TOP 1 VALUE c.id FROM c ORDER BY RANK RRF(VectorDistance(c.embedding, [0, 1, 0]), FullTextScore(c.text, 'refund'), [0.1, 5])");
  assert.equal(weighted[0], 'refund');
  assert.throws(() => run("SELECT FullTextScore(c.text, 'x') FROM c"), error => error.status === 400);
  assert.throws(() => run("SELECT * FROM c WHERE FullTextContains(c.customerId, 'c1')"), error => error.status === 400);
});

test('comparisons, OR, nested paths and OFFSET LIMIT', () => {
  const rows = [{ id: 'a', n: 1, meta: { kind: 'x' } }, { id: 'b', n: 5, meta: { kind: 'y' } }, { id: 'c', n: 9 }];
  const q = (query, parameters) => runQuery(compileQuery({ query, parameters }), rows);
  assert.deepEqual(q('SELECT VALUE c.id FROM c WHERE c.n >= 5 OR c.meta.kind = "x" ORDER BY c.n DESC'), ['c', 'b', 'a']);
  assert.deepEqual(q('SELECT c.meta.kind FROM c WHERE NOT (c.n > 3)'), [{ kind: 'x' }]);
  assert.deepEqual(q('SELECT VALUE c.id FROM c ORDER BY c.n OFFSET 1 LIMIT 1'), ['b']);
  assert.deepEqual(q('SELECT VALUE COUNT(1) FROM c WHERE IS_DEFINED(c.meta)'), [2]);
});

test('container vector, full-text and TTL policies are validated by the control plane', () => {
  const put = resource => capturedProviderValidation({ method: 'PUT', resourceType: 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers',
    providerRoute: { typePath: 'databaseAccounts/acct/sqlDatabases/db/containers/memory' },
    body: { properties: { resource: { id: 'memory', partitionKey: { paths: ['/customerId'], kind: 'Hash' }, ...resource } } } });
  assert.equal(put({ ...memoryContainer, defaultTtl: 3600 }), null);
  for (const invalid of [
    { vectorEmbeddingPolicy: { vectorEmbeddings: [{ path: '/v', dataType: 'float64', dimensions: 3 }] } },
    { vectorEmbeddingPolicy: { vectorEmbeddings: [{ path: '/v', dimensions: 768 }] }, indexingPolicy: { vectorIndexes: [{ path: '/v', type: 'flat' }] } },
    { indexingPolicy: { vectorIndexes: [{ path: '/missing', type: 'diskANN' }] } },
    { indexingPolicy: { fullTextIndexes: [{ path: '/text' }] } },
    { defaultTtl: 0 },
  ]) assert.equal(put(invalid)?.status, 400, JSON.stringify(invalid));
});

function memoryStore(clock) {
  const rows = new Map();
  const id = key => JSON.stringify([key.accountId.toLowerCase(), key.database, key.container, key.partition, key.id]);
  const scope = key => JSON.stringify([key.accountId.toLowerCase(), key.database, key.container, key.partition]);
  return {
    async create(key, body) { if (rows.has(id(key))) return { created: false }; rows.set(id(key), { key, body, ts: clock.value }); return { created: true, body }; },
    async upsert(key, body) { rows.set(id(key), { key, body, ts: clock.value }); return { body }; },
    async delete(key) { return rows.delete(id(key)); },
    async deletePartition(key) { for (const [k, row] of rows) if (scope(row.key) === scope(key)) rows.delete(k); },
    async readEntry(key) { const row = rows.get(id(key)); return row ? { body: row.body, ts: row.ts } : null; },
    async read(key) { return rows.get(id(key))?.body ?? null; },
    async listPartitionEntries(key) { return [...rows.values()].filter(row => scope(row.key) === scope(key)).map(row => ({ body: row.body, ts: row.ts })); },
    async listPartition(key) { return (await this.listPartitionEntries(key)).map(entry => entry.body); },
    size: () => rows.size,
  };
}

async function memoryFixture(t, store, clock) {
  const subscription = '00000000-0000-0000-0000-000000000000', tenant = '11111111-1111-4111-8111-111111111111';
  const principal = '22222222-2222-4222-8222-222222222222', issuer = 'https://identity.globalstack.test/cosmos';
  const accountId = `/subscriptions/${subscription}/resourceGroups/agent/providers/Microsoft.DocumentDB/databaseAccounts/agentmemory`;
  const pair = await generateKeyPair('RS256');
  const key = { ...await exportJWK(pair.publicKey), kid: 'memory', alg: 'RS256', use: 'sig' };
  const resources = new Map();
  const add = (resourceId, type, properties) => resources.set(resourceId.toLowerCase(), { id: resourceId, type, name: resourceId.split('/').at(-1), properties });
  add(accountId, 'Microsoft.DocumentDB/databaseAccounts', { disableLocalAuth: true, provisioningState: 'Succeeded' });
  add(`${accountId}/sqlDatabases/agent`, 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases', {});
  add(`${accountId}/sqlDatabases/agent/containers/memory`, 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers',
    { resource: { id: 'memory', partitionKey: { paths: ['/customerId'], kind: 'Hash' }, defaultTtl: 60, ...memoryContainer } });
  add(`${accountId}/sqlRoleAssignments/33333333-3333-4333-8333-333333333333`, 'Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments', {
    principalId: principal, roleDefinitionId: `${accountId}/sqlRoleDefinitions/00000000-0000-0000-0000-000000000002`, scope: `${accountId}/dbs/agent` });
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ iss: issuer, tid: tenant, oid: principal, aud: 'https://cosmos.azure.com/', iat: now, nbf: now - 1, exp: now + 300 })
    .setProtectedHeader({ alg: 'RS256', kid: key.kid }).sign(pair.privateKey);
  const server = createServer(createCosmosItemHandler({ resourceStore: { resources }, itemStore: store,
    trusts: [{ issuer, tenantId: tenant, subscriptionIds: [subscription], jwks: { keys: [key] } }], now: () => clock.value }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return (method, path, { body, partition = 'c1', headers = {} } = {}) => new Promise((resolve, reject) => {
    const bytes = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = httpRequest(`http://127.0.0.1:${server.address().port}/dbs/agent/colls/memory/${path}`, { method, headers: {
      host: 'agentmemory.documents.azure.com', authorization: encodeURIComponent(`type=aad&ver=1.0&sig=${token}`),
      'x-ms-date': new Date().toUTCString(), 'x-ms-version': '2018-12-31', 'x-ms-documentdb-partitionkey': JSON.stringify([partition]),
      ...(bytes ? { 'content-length': bytes.length } : {}), ...headers } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
      res.on('end', () => { const text = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }); });
    });
    req.on('error', reject); req.end(bytes);
  });
}

test('agent memory: hybrid recall within a partition, isolation, TTL expiry, upsert and erase', async t => {
  const clock = { value: 1_000_000 }, store = memoryStore(clock);
  const call = await memoryFixture(t, store, clock);
  const query = (body, partition = 'c1') => call('POST', 'docs', { body, partition, headers: { 'x-ms-documentdb-isquery': 'true', 'content-type': 'application/query+json' } });
  for (const item of items) assert.equal((await call('POST', 'docs', { body: item })).status, 201);
  assert.equal((await call('POST', 'docs', { body: { id: 'other', customerId: 'c2', text: 'refund for another customer', ttl: -1, embedding: [1, 0, 0] }, partition: 'c2' })).status, 201);
  assert.equal((await call('POST', 'docs', { body: { id: 'pinned', customerId: 'c1', text: 'permanent refund preference', ttl: -1, embedding: [1, 0, 0] } })).status, 201);
  const recall = await query({ query: "SELECT TOP 2 c.id, c.text FROM c ORDER BY RANK RRF(VectorDistance(c.embedding, @v), FullTextScore(c.text, 'refund kettle'))",
    parameters: [{ name: '@v', value: [1, 0, 0] }] });
  assert.equal(recall.status, 200);
  assert.equal(recall.body.Documents[0].id, 'refund');
  assert.ok(recall.body.Documents.every(row => row.id !== 'other'));
  const wrong = await query({ query: 'SELECT TOP 1 c.id FROM c ORDER BY VectorDistance(c.embedding, @v)', parameters: [{ name: '@v', value: [1, 0] }] });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.code, 'BadRequest');

  assert.equal((await call('POST', 'docs', { body: { ...items[1], text: 'Customer moved again' }, headers: { 'x-ms-documentdb-is-upsert': 'true' } })).status, 200);
  assert.equal((await call('GET', 'docs/address')).body.text, 'Customer moved again');
  assert.equal((await call('PUT', 'docs/missing', { body: { id: 'missing', customerId: 'c1' } })).status, 404);

  clock.value += 61_000;
  assert.equal((await call('GET', 'docs/refund')).status, 404, 'expired at the container default TTL');
  assert.deepEqual((await query({ query: 'SELECT VALUE c.id FROM c' })).body.Documents, ['pinned']);
  assert.equal((await call('POST', 'docs', { body: items[0] })).status, 201, 'an expired id can be recreated');

  assert.equal((await call('DELETE', 'docs/pinned')).status, 204);
  assert.equal((await call('POST', 'operations/partitionkeydelete')).status, 200);
  assert.deepEqual((await query({ query: 'SELECT VALUE COUNT(1) FROM c' })).body.Documents, [0]);
  assert.deepEqual((await query({ query: 'SELECT VALUE c.id FROM c' }, 'c2')).body.Documents, ['other']);
});
