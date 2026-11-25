import assert from 'node:assert/strict';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

test('API policies are validated when saved', async t => {
  const subscription = '00000000-0000-0000-0000-000000000000', store = new ResourceStore();
  store.putResourceGroup(subscription, 'g', { location: 'westus2' });
  const server = createArmServer({ store });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); });
  const put = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=2024-05-01`, { method: 'PUT',
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const service = `/subscriptions/${subscription}/resourceGroups/g/providers/Microsoft.ApiManagement/service/gw`;
  assert.ok([200, 201].includes((await put(service, { location: 'westus2', sku: { name: 'Developer', capacity: 1 }, properties: { publisherEmail: 'a@example.com', publisherName: 'a' } })).status));
  assert.ok([200, 201].includes((await put(`${service}/apis/fin`, { properties: { displayName: 'Fin', path: 'fin', serviceUrl: 'https://example.com', protocols: ['https'] } })).status));
  const good = await put(`${service}/apis/fin/policies/policy`, { properties: { format: 'rawxml', value: '<policies><inbound><base /></inbound></policies>' } });
  assert.ok([200, 201].includes(good.status));
  const bad = await put(`${service}/apis/fin/policies/policy`, { properties: { format: 'rawxml', value: '<policies><inbound><no-such-policy /></inbound></policies>' } });
  assert.equal(bad.status, 400); assert.equal(bad.body.error.code, 'ValidationError');
});
