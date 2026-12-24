import assert from 'node:assert/strict';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';

test('database child GETs distinguish missing servers from unsupported operations', async t => {
  const store = new ResourceStore();
  const { subscriptionId } = store;
  store.putResourceGroup(subscriptionId, 'data', { location: 'eastus' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/subscriptions/${subscriptionId}/resourceGroups/data/providers/`;
  async function read(path, version) {
    const response = await fetch(base + path + '?api-version=' + version, {
      headers: { authorization: 'Bearer globalstack-local-token' },
    });
    const body = await response.json();
    return [response.status, body.error?.code ?? body.value];
  }
  const sql = 'Microsoft.Sql/servers', pg = 'Microsoft.DBforPostgreSQL/flexibleServers';
  const cosmos = 'Microsoft.DocumentDB/databaseAccounts';
  for (const [type, version, children] of [
    [sql, '2023-08-01', ['databases/orders/restorePoints']],
    [pg, '2024-08-01', ['configurations', 'firewallRules', 'backups']],
    [cosmos, '2024-05-15', ['sqlDatabases', 'mongodbDatabases', 'cassandraKeyspaces', 'gremlinDatabases', 'tables']],
  ]) {
    for (const child of children) {
      for (const suffix of ['', '/item']) {
        const path = type + '/absent/' + child + suffix;
        assert.deepEqual(await read(path, version), [404, 'ResourceNotFound'], path);
        assert.deepEqual(await read(path.toLowerCase(), version), [404, 'ResourceNotFound'], path);
      }
    }
    const [providerNamespace, kind] = type.split('/');
    store.putResource({ subscriptionId, resourceGroupName: 'data', providerNamespace, typePath: kind + '/present',
      apiVersion: version, capability: capabilityForResourceType(type), body: { location: 'eastus', properties: {} } });
  }
  assert.deepEqual(await read(sql + '/absent/databases/orders/replicationLinks', '2023-08-01'), [404, 'ParentResourceNotFound']);
  assert.deepEqual(await read(sql + '/present/databases/orders/restorePoints', '2023-08-01'), [404, 'ParentResourceNotFound']);
  assert.deepEqual(await read(pg + '/present/configurations', '2024-08-01'), [200, []]);
  assert.deepEqual(await read(pg + '/present/backups', '2024-08-01'), [501, 'GlobalStackResourceTypeNotEmulated']);
  assert.deepEqual(await read(cosmos + '/present/mongodbDatabases', '2024-05-15'), [501, 'GlobalStackResourceTypeNotEmulated']);
});

test('database child GETs report ResourceGroupNotFound when the resource group is absent', async t => {
  const store = new ResourceStore();
  const { subscriptionId } = store;
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/subscriptions/${subscriptionId}/resourceGroups/absent/providers/Microsoft.DocumentDB/databaseAccounts/missing/sqlDatabases?api-version=2024-05-15`;
  const response = await fetch(url, { headers: { authorization: 'Bearer globalstack-local-token' } });
  const body = await response.json();
  assert.equal(response.status, 404);
  assert.equal(body.error.code, 'ResourceGroupNotFound');
});
