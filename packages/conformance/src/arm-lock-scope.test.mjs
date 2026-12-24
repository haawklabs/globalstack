import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

test('an unsupported management lock identifies its own provider and never writes a child record', async t => {
  const store = new ResourceStore();
  store.putResourceGroup(store.subscriptionId, 'scope', { location: 'westus2' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const sub = `http://127.0.0.1:${server.address().port}/subscriptions/${store.subscriptionId}`;
  const group = sub + '/resourceGroups/scope';
  for (const scope of [sub, group, group + '/providers/Microsoft.Storage/storageAccounts/demo']) {
    const url = scope + '/providers/Microsoft.Authorization/locks/keep?api-version=2020-05-01';
    const response = await fetch(url, {
      method: 'PUT', headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      body: JSON.stringify({ properties: { level: 'CanNotDelete' } }),
    });
    assert.equal(response.status, 501);
    const { error } = await response.json();
    assert.equal(error.code, 'GlobalStackResourceTypeNotEmulated');
    assert.match(error.message, /Microsoft\.Authorization\/locks/);
  }
  assert.equal(store.resources.size, 0);
});
