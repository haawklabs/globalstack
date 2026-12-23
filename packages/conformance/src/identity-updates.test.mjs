import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

test('a user-assigned identity supports tag changes without moving or replacing the principal', async t => {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  store.putResourceGroup(store.subscriptionId, 'rg', { location: 'westus2' });
  const group = `/subscriptions/${store.subscriptionId}/resourceGroups/rg`;
  const url = `http://127.0.0.1:${server.address().port}${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/worker`;
  const call = async (method, body) => {
    const response = await fetch(url + '?api-version=2024-11-30', {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return [response.status, await response.json()];
  };
  const patch = { tags: { phase: 'updated' } };
  const [missing, error] = await call('PATCH', patch);
  assert.equal(missing, 404);
  assert.equal(error.error.code, 'ResourceNotFound');
  const [status, created] = await call('PUT', { location: 'West US 2' });
  assert.equal(status, 201);
  assert.equal(created.location, 'westus2');
  const [updated, identity] = await call('PATCH', patch);
  assert.equal(updated, 200);
  assert.deepEqual(identity.tags, patch.tags);
  assert.equal(identity.properties.principalId, created.properties.principalId);
  assert.equal(identity.properties.clientId, created.properties.clientId);
  const [conflict, rejected] = await call('PUT', { location: 'eastus', tags: {} });
  assert.equal(conflict, 409);
  assert.equal(rejected.error.code, 'InvalidResourceLocation');
  assert.deepEqual(await call('GET'), [200, identity]);
});
