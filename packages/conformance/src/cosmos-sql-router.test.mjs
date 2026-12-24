import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { listKeysResultForResourceId } from '../../core/src/resource-store.mjs';
import { createCosmosSqlRouter } from '../../azure-data-plane/src/cosmos-sql-router.mjs';

test('Cosmos SQL router reads x-ms-documentdb-isquery without regard to case', async t => {
  const id = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.DocumentDB/databaseAccounts/acct1';
  const keys = listKeysResultForResourceId(id);
  const router = createCosmosSqlRouter();
  router.registerAccount({ accountName: 'acct1', id });
  const server = createServer(router.handler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const post = (path, body, { key = keys.primaryMasterKey, headers = {} } = {}) => new Promise((resolve, reject) => {
    const date = new Date().toUTCString(), parts = path.split('/');
    const message = ['post', parts.at(-1), parts.slice(0, -1).join('/'), date.toLowerCase(), '', ''].join('\n');
    const sig = createHmac('sha256', Buffer.from(key, 'base64')).update(message).digest('base64');
    const req = request({ host: '127.0.0.1', port: server.address().port, path: `/${path}`, method: 'POST', headers: { host: 'acct1.documents.azure.com',
      'x-ms-version': '2018-12-31', 'x-ms-date': date, authorization: encodeURIComponent(`type=master&ver=1.0&sig=${sig}`), ...headers } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.setTimeout(2000, () => req.destroy(new Error('timed out'))); req.on('error', reject); req.end(JSON.stringify(body));
  });

  assert.equal((await post('dbs', { id: 'db' })).status, 201);
  assert.equal((await post('dbs/db/colls', { id: 'items', partitionKey: { paths: ['/pk'] } })).status, 201);
  assert.equal((await post('dbs/db/colls/items/docs', { id: '1', pk: 'p' }, { headers: { 'x-ms-documentdb-partitionkey': '["p"]' } })).status, 201);
  for (const flag of ['true', 'True', 'TRUE']) {
    for (const key of [keys.primaryMasterKey, keys.primaryReadonlyMasterKey]) {
      const result = await post('dbs/db/colls/items/docs', { query: 'SELECT * FROM c' }, { key, headers: { 'x-ms-documentdb-isquery': flag, 'content-type': 'application/query+json' } });
      assert.equal(result.status, 200, `${flag}: ${JSON.stringify(result.body)}`);
      assert.deepEqual(result.body.Documents.map(item => item.id), ['1']);
    }
  }
  // Without the header the same POST is still a document create, which a read-only key may not do.
  assert.equal((await post('dbs/db/colls/items/docs', { id: '2', pk: 'p' }, { key: keys.primaryReadonlyMasterKey, headers: { 'x-ms-documentdb-partitionkey': '["p"]' } })).status, 401);
  assert.equal((await post('dbs/db/colls/items/docs', { id: '2', pk: 'p' }, { headers: { 'x-ms-documentdb-isquery': 'false', 'x-ms-documentdb-partitionkey': '["p"]' } })).status, 201);
});
