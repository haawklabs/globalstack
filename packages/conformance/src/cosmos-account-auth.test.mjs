import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore, listKeysResultForResourceId } from '../../core/src/resource-store.mjs';
import { createCosmosItemHandler } from '../../azure-data-plane/src/cosmos-item-router.mjs';

test('Cosmos SQL keys bind the account, method, path, and date while preserving network policy', async () => {
  const store = new ResourceStore();
  const id = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.DocumentDB/databaseAccounts/memory';
  const account = { id, name: 'memory', type: 'Microsoft.DocumentDB/databaseAccounts', properties: {} };
  const db = id + '/sqlDatabases/Db';
  store.resources.set(id.toLowerCase(), account);
  store.resources.set(db.toLowerCase(), {});
  store.resources.set(db.toLowerCase() + '/containers/items', { properties: { resource: { partitionKey: { paths: ['/pk'] } } } });
  let revokeOnRead = false, deletes = 0;
  const handler = createCosmosItemHandler({ resourceStore: store, itemStore: {
    async read() {
      if (revokeOnRead) account.properties.disableLocalAuth = true;
      return { id: 'doc' };
    },
    async delete() { deletes++; },
  } });
  const keys = listKeysResultForResourceId(id);
  const path = 'dbs/Db/colls/items/docs/doc';
  async function call(key, method = 'GET', signed = path, date = new Date().toUTCString(), verb = method) {
    const message = [verb.toLowerCase(), 'docs', signed, date.toLowerCase(), '', ''].join('\n');
    const sig = createHmac('sha256', Buffer.from(key, 'base64')).update(message).digest('base64');
    const headers = { host: 'memory.documents.azure.com', 'x-ms-version': '2018-12-31', 'x-ms-date': date,
      'x-ms-documentdb-partitionkey': '["x"]', authorization: encodeURIComponent('type=master&ver=1.0&sig=' + sig) };
    let status;
    await handler({ method, url: '/' + path, headers }, { writeHead(code) { status = code; }, end() {} });
    return status;
  }
  for (const key of Object.values(keys)) assert.equal(await call(key), 200);
  assert.equal(await call(keys.primaryMasterKey, 'DELETE'), 204);
  assert.equal(await call(keys.secondaryReadonlyMasterKey, 'DELETE'), 401);
  assert.equal(await call(keys.primaryMasterKey, 'DELETE', path, undefined, 'GET'), 401);
  assert.equal(await call(keys.primaryMasterKey, 'GET', path.toLowerCase()), 401);
  assert.equal(await call(keys.primaryMasterKey, 'GET', path, new Date(0).toUTCString()), 400);
  assert.equal(await call(listKeysResultForResourceId(id + '2').primaryMasterKey), 401);
  revokeOnRead = true;
  assert.equal(await call(keys.primaryMasterKey, 'DELETE'), 401);
  assert.equal(deletes, 1);
  revokeOnRead = false;
  account.properties.disableLocalAuth = false;
  account.properties.publicNetworkAccess = 'Disabled';
  assert.equal(await call(keys.primaryMasterKey), 403);
  account.properties.disableLocalAuth = true;
  assert.equal(await call(keys.primaryMasterKey), 401);
});

test('Cosmos SQL items follow their partition, and read-only keys may query with any header case', async t => {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg';
  const id = `${group}/providers/Microsoft.DocumentDB/databaseAccounts/memory`, container = `${id}/sqlDatabases/db/containers/items`;
  async function arm(method, path, body, version = '2024-05-15') {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=${version}`, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await response.text();
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : null;
  }
  await arm('PUT', group, { location: 'eastus' }, '2021-04-01');
  await arm('PUT', id, { location: 'eastus', kind: 'GlobalDocumentDB', properties: { databaseAccountOfferType: 'Standard', locations: [{ locationName: 'eastus', failoverPriority: 0 }] } });
  for (let attempt = 0; attempt < 4; attempt += 1) if ((await arm('GET', id)).properties.provisioningState === 'Succeeded') break;
  await arm('PUT', `${id}/sqlDatabases/db`, { properties: { resource: { id: 'db' } } });
  await arm('PUT', container, { properties: { resource: { id: 'items', partitionKey: { paths: ['/pk'], kind: 'Hash' } } } });
  const rows = new Map(), at = key => `${key.partition}/${key.id}`;
  const handler = createCosmosItemHandler({ resourceStore: store, itemStore: {
    async create(key, body) { const created = !rows.has(at(key)); if (created) rows.set(at(key), body); return { created, body }; },
    async upsert(key, body) { rows.set(at(key), body); return { body }; },
    async read(key) { return rows.get(at(key)) ?? null; },
    async delete(key) { rows.delete(at(key)); },
    async listPartition(key) { return [...rows].filter(([row]) => row.startsWith(`${key.partition}/`)).map(([, body]) => body); },
  } });
  const keys = await arm('POST', `${id}/listKeys`), readonlyKeys = await arm('POST', `${id}/readonlykeys`), link = 'dbs/db/colls/items';
  async function call(method, item, body, { key = keys.primaryMasterKey, host = 'memory', partition = 'a', headers = {} } = {}) {
    const date = new Date().toUTCString();
    const message = [method.toLowerCase(), 'docs', item ? `${link}/docs/${item}` : link, date.toLowerCase(), '', ''].join('\n');
    const sig = createHmac('sha256', Buffer.from(key, 'base64')).update(message).digest('base64');
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), { method, url: `/${link}/docs${item ? `/${item}` : ''}`,
      headers: { host: `${host}.documents.azure.com`, 'x-ms-version': '2018-12-31', 'x-ms-date': date, 'x-ms-documentdb-partitionkey': JSON.stringify([partition]),
        authorization: encodeURIComponent(`type=master&ver=1.0&sig=${sig}`), ...headers } });
    const result = {};
    await handler(req, { writeHead(status) { result.status = status; }, end(bytes) { result.body = bytes && JSON.parse(bytes); } });
    return result;
  }
  const first = { id: '1', pk: 'a', score: 1 };
  assert.equal((await call('POST', null, first, { host: 'missing' })).status, 404);
  assert.equal((await call('POST', null, first)).status, 201);
  assert.equal((await call('POST', null, first)).status, 409);
  assert.equal((await call('PUT', '1', { ...first, pk: 'b' })).status, 400);
  assert.equal((await call('PUT', '1', { ...first, score: 2 })).status, 200);
  assert.equal((await call('DELETE', '1', null, { partition: 'b' })).status, 404);
  assert.equal((await call('GET', '1')).body.score, 2);
  for (const key of [keys.primaryReadonlyMasterKey, readonlyKeys.primaryReadonlyMasterKey, readonlyKeys.secondaryReadonlyMasterKey]) {
    assert.equal((await call('GET', '1', null, { key })).status, 200);
    assert.equal((await call('POST', null, { id: '2', pk: 'a' }, { key })).status, 401);
  }
  for (const flag of ['true', 'True', 'TRUE']) {
    for (const key of [keys.primaryMasterKey, keys.primaryReadonlyMasterKey]) {
      const result = await call('POST', null, { query: 'SELECT * FROM c' }, { key, headers: { 'x-ms-documentdb-isquery': flag, 'content-type': 'application/query+json' } });
      assert.deepEqual([result.status, result.body.Documents?.map(item => item.id)], [200, ['1']], flag);
    }
  }
  const second = { id: '2', pk: 'a' };
  assert.equal((await call('POST', null, second, { headers: { 'x-ms-documentdb-isquery': 'false' } })).status, 201);
  assert.equal((await call('DELETE', '1')).status, 204);
  assert.equal((await call('GET', '1')).status, 404);
  await arm('DELETE', container);
  assert.equal((await call('GET', '2')).status, 404);
});
