import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';

const group = `/subscriptions/${localIdentity.subscriptionId}/resourceGroups/search-keys`, service = `${group}/providers/Microsoft.Search/searchServices/keyed`;

async function fixture(t) {
  const store = new ResourceStore(), runtime = createEmulatorRuntime({ store });
  const arm = createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource });
  const search = createServer(runtime.searchRouter.handler());
  for (const server of [arm, search]) {
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  }
  t.after(() => runtime.dispose());
  const call = (port, method, path, { body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: port.address().port, method, path, headers: { 'content-type': 'application/json', ...headers } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => { const text = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }); });
    });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  const armCall = (method, path, body) => call(arm, method, `${path}${path.includes('?') ? '&' : '?'}api-version=2025-05-01`, { body, headers: { authorization: `Bearer ${localIdentity.accessToken}` } });
  const data = (method, path, key, body) => call(search, method, `${path}?api-version=2024-07-01`, { body, headers: { host: 'keyed.search.windows.net', ...(key ? { 'api-key': key } : {}) } });
  assert.equal((await armCall('PUT', group.replace(/\/providers.*$/, ''), { location: 'westus2' })).status < 300, true);
  return { armCall, data };
}

test('Search services issue admin and query keys through ARM and enforce them on the data plane', async t => {
  const { armCall, data } = await fixture(t);
  await armCall('PUT', `/subscriptions/${localIdentity.subscriptionId}/resourceGroups/search-keys?api-version=2021-04-01`, { location: 'westus2' });
  const created = await armCall('PUT', service, { location: 'westus2', sku: { name: 'basic' }, properties: { replicaCount: 1, partitionCount: 1 } });
  assert.ok(created.status < 300, JSON.stringify(created.body));

  const admin = (await armCall('POST', `${service}/listAdminKeys`)).body;
  assert.match(admin.primaryKey, /^[A-Z0-9]{52}$/);
  assert.notEqual(admin.primaryKey, admin.secondaryKey);
  const queryKeys = (await armCall('POST', `${service}/listQueryKeys`)).body.value;
  assert.equal(queryKeys.length, 1);
  const query = queryKeys[0].key;

  const index = { name: 'docs', fields: [{ name: 'id', type: 'Edm.String', key: true }, { name: 'text', type: 'Edm.String', searchable: true }] };
  assert.equal((await data('PUT', "/indexes('docs')", 'made-up-key', index)).status, 403, 'an unknown key is refused');
  assert.equal((await data('PUT', "/indexes('docs')", query, index)).status, 403, 'a query key cannot create an index');
  assert.equal((await data('PUT', "/indexes('docs')", admin.secondaryKey, index)).status, 201);
  assert.equal((await data('POST', '/indexes/docs/docs/search.index', query, { value: [{ '@search.action': 'upload', id: '1', text: 'hello' }] })).status, 403, 'a query key cannot write documents');
  assert.equal((await data('POST', '/indexes/docs/docs/search.index', admin.primaryKey, { value: [{ '@search.action': 'upload', id: '1', text: 'hello' }] })).status, 200);
  assert.equal((await data('POST', '/indexes/docs/docs/search', query, { search: 'hello' })).status, 200, 'a query key can search');
  assert.equal((await data('GET', '/indexes', query)).status, 403, 'a query key cannot list indexes');

  const regenerated = (await armCall('POST', `${service}/regenerateAdminKey/primary`)).body;
  assert.notEqual(regenerated.primaryKey, admin.primaryKey);
  assert.equal(regenerated.secondaryKey, admin.secondaryKey);
  assert.equal((await data('GET', '/indexes', admin.primaryKey)).status, 403, 'a regenerated key stops working');
  assert.equal((await data('GET', '/indexes', regenerated.primaryKey)).status, 200);

  const extra = (await armCall('POST', `${service}/createQueryKey/reporting`)).body;
  assert.equal(extra.name, 'reporting');
  assert.equal((await data('POST', '/indexes/docs/docs/search', extra.key, { search: 'hello' })).status, 200);
  assert.equal((await armCall('DELETE', `${service}/deleteQueryKey/${extra.key}`)).status, 204);
  assert.equal((await data('POST', '/indexes/docs/docs/search', extra.key, { search: 'hello' })).status, 403, 'a deleted query key stops working');
  assert.equal((await armCall('POST', `${service}/regenerateAdminKey/tertiary`)).status, 400);
});
