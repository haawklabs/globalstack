import assert from 'node:assert/strict';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

test('API Management child reads distinguish a missing service from a missing API', async t => {
  const store = new ResourceStore();
  store.putResourceGroup(store.subscriptionId, 'gateway', { location: 'eastus' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/subscriptions/${store.subscriptionId}` +
    '/resourceGroups/gateway/providers/Microsoft.ApiManagement/service/orders';
  const call = async (path, version, body) => {
    const res = await fetch(`${base}${path}?api-version=${version}`, {
      method: body ? 'PUT' : 'GET',
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  for (const version of ['2022-08-01', '2024-05-01']) {
    for (const path of ['/products', '/products/basic', '/namedValues/key', '/apis/catalog/operations', '/apis/catalog/schemas/model']) {
      const result = await call(path, version);
      assert.deepEqual([result.status, result.body.error?.code], [404, 'ResourceNotFound'], path);
      assert.match(result.body.error.message, /service\/orders'/i);
    }
  }
  const version = '2024-05-01';
  const created = await call('', version, {
    location: 'eastus', sku: { name: 'Developer', capacity: 1 },
    properties: { publisherEmail: 'owner@example.com', publisherName: 'Orders' },
  });
  assert.ok([200, 201].includes(created.status));
  const products = await call('/products', version);
  assert.deepEqual([products.status, products.body.value], [200, []]);
  const operations = await call('/apis/catalog/operations', version);
  assert.deepEqual([operations.status, operations.body.error?.code], [404, 'ParentResourceNotFound']);
});
