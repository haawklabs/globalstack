import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

test('a load balancer whose frontend IP configurations are not an array is rejected with 400', async t => {
  const store = new ResourceStore();
  store.putResourceGroup(store.subscriptionId, 'balancers', { location: 'westus2' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const id = name => `/subscriptions/${store.subscriptionId}/resourceGroups/balancers/providers/Microsoft.Network/loadBalancers/${name}`;
  const call = async (method, path, frontendIPConfigurations) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=2023-09-01`, {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      body: method === 'PUT' ? JSON.stringify({ location: 'westus2', sku: { name: 'Standard' }, properties: { frontendIPConfigurations } }) : undefined });
    return { status: response.status, body: await response.json() };
  };
  for (const value of [{}, 0, 5, false, true, '', 'frontend']) {
    const result = await call('PUT', id('broken'), value);
    assert.equal(result.status, 400, JSON.stringify(value));
    assert.deepEqual(result.body.error, { code: 'InvalidRequestFormat', message: 'Cannot parse the request.', details: [] }, JSON.stringify(value));
  }
  assert.equal((await call('GET', id('broken'))).status, 404);
  assert.equal((await call('PUT', id('empty'), [])).status, 201);
  assert.equal((await call('PUT', id('null-frontends'), null)).status, 201);
});
