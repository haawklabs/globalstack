import assert from 'node:assert/strict';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const privateLinks = ['privateEndpointConnections', 'privateEndpointConnections/endpoint', 'privateLinkResources'];

async function missingParent(t, provider, version) {
  const store = new ResourceStore();
  store.putResourceGroup(store.subscriptionId, 'ai', { location: 'eastus' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/subscriptions/${store.subscriptionId}` +
    `/resourceGroups/ai/providers/${provider}/missing`;
  return async (paths, code) => {
    for (const path of paths) {
      const response = await fetch(`${base}/${path}?api-version=${version}`, {
        headers: { authorization: 'Bearer globalstack-local-token' },
      });
      assert.equal(response.status, 404, path);
      assert.equal((await response.json()).error.code, code, path);
    }
  };
}

test('Search reports a missing service for private link item and collection reads', async t => {
  const check = await missingParent(t, 'Microsoft.Search/searchServices', '2025-05-01');
  await check([...privateLinks, 'sharedPrivateLinkResources', 'sharedPrivateLinkResources/link'], 'ResourceNotFound');
});

test('Cognitive Services distinguishes private link reads from missing account operations', async t => {
  const check = await missingParent(t, 'Microsoft.CognitiveServices/accounts', '2025-06-01');
  await check(privateLinks, 'ParentResourceNotFound');
  await check(['deployments', 'deployments/model', 'raiPolicies', 'raiPolicies/policy', 'models', 'usages'],
    'ResourceNotFound');
});
