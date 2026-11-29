import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { createSearchRouter } from '../../azure-data-plane/src/search-router.mjs';

test('Search fills Azure field defaults, reports updates with 200 and wraps responses with @odata.context', async t => {
  const router = createSearchRouter();
  router.registerService({ serviceName: 'defaults' });
  const server = createServer(router.handler());
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => server.close(done)));
  const call = (method, path, body) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, method, path: `${path}?api-version=2024-07-01`,
      headers: { host: 'defaults.search.windows.net', 'api-key': 'local', 'content-type': 'application/json' } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || 'null') }));
    });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  const index = { name: 'items', fields: [{ name: 'id', type: 'Edm.String', key: true }, { name: 'category', type: 'Edm.String' },
    { name: 'tags', type: 'Collection(Edm.String)' }, { name: 'price', type: 'Edm.Int32', sortable: false }] };
  const created = await call('PUT', "/indexes('items')", index);
  assert.equal(created.status, 201);
  assert.equal(created.body['@odata.context'], 'https://defaults.search.windows.net/$metadata#indexes/$entity');
  const field = name => created.body.fields.find(item => item.name === name);
  assert.deepEqual([field('category').searchable, field('category').filterable, field('category').sortable, field('category').facetable, field('category').retrievable], [true, true, true, true, true]);
  assert.equal(field('tags').sortable, false, 'collections are not sortable');
  assert.equal(field('price').searchable, false, 'numbers are not searchable');
  assert.equal(field('price').sortable, false, 'an explicit attribute is kept');
  assert.equal(created.body.similarity['@odata.type'], '#Microsoft.Azure.Search.BM25Similarity');
  assert.equal((await call('PUT', "/indexes('items')", index)).status, 200, 'updating an existing index returns 200');

  assert.equal((await call('POST', "/indexes('items')/docs/search.index", { value: [{ '@search.action': 'upload', id: '1', category: 'tools' }, { '@search.action': 'upload', id: '2', category: 'books' }] })).status, 200);
  const filtered = await call('POST', "/indexes('items')/docs/search", { search: '*', filter: "category eq 'tools'" });
  assert.equal(filtered.status, 200, 'a field filterable by default can be filtered');
  assert.deepEqual(filtered.body.value.map(item => item.id), ['1']);
  assert.equal(filtered.body['@odata.context'], "https://defaults.search.windows.net/indexes('items')/$metadata#docs(*)");
  assert.equal((await call('GET', '/indexes')).body['@odata.context'], 'https://defaults.search.windows.net/$metadata#indexes');
});
