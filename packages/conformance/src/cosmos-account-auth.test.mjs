import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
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
