import assert from 'node:assert/strict';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';

test('missing vaults and HSMs distinguish private link reads from key reads', async t => {
  const store = new ResourceStore();
  const { subscriptionId } = store;
  for (const group of ['east', 'west']) store.putResourceGroup(subscriptionId, group, { location: 'eastus' });
  store.putResource({ subscriptionId, resourceGroupName: 'east', providerNamespace: 'Microsoft.KeyVault',
    typePath: 'vaults/orders', body: { location: 'eastus', properties: {} }, apiVersion: '2024-11-01',
    capability: capabilityForResourceType('Microsoft.KeyVault/vaults') });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/subscriptions/' + subscriptionId + '/resourceGroups/';
  async function read(path, version = '2024-11-01', group = 'west') {
    const response = await fetch(base + group + '/providers/Microsoft.KeyVault/' + path + '?api-version=' + version,
      { headers: { authorization: 'Bearer globalstack-local-token' } });
    const body = await response.json();
    return [response.status, body.error?.code ?? body.value];
  }
  for (const version of ['2023-07-01', '2024-11-01', '2025-05-01', '2026-02-01', '2026-05-15']) {
    for (const parent of ['vaults/orders', 'managedHSMs/orders']) {
      for (const suffix of ['privateEndpointConnections', 'privateEndpointConnections/pe', 'privateLinkResources',
        'privateLinkResources/target', 'PRIVATELINKRESOURCES']) {
        assert.deepEqual(await read(parent + '/' + suffix, version), [404, 'ResourceNotFound'], suffix);
      }
      for (const suffix of ['keys', 'keys/key01']) {
        assert.deepEqual(await read(parent + '/' + suffix, version), [404, 'ParentResourceNotFound'], suffix);
      }
    }
  }
  assert.deepEqual(await read('vaults/orders/secrets'), [404, 'ParentResourceNotFound']);
  assert.deepEqual(await read('vaults/orders/privateEndpointConnections', undefined, 'east'), [200, []]);
  assert.deepEqual(await read('managedHSMs/orders/privateLinkResources', undefined, 'absent'), [404, 'ResourceGroupNotFound']);
});

test('vault and HSM missing-parent guard does not intercept deeper nested key routes', async t => {
  const store = new ResourceStore();
  const { subscriptionId } = store;
  store.putResourceGroup(subscriptionId, 'west', { location: 'eastus' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/subscriptions/${subscriptionId}/resourceGroups/west/providers/Microsoft.KeyVault/managedHSMs/orders/keys/key01/versions?api-version=2024-11-01`;
  const response = await fetch(url, { headers: { authorization: 'Bearer globalstack-local-token' } });
  const body = await response.json();
  assert.equal(response.status, 501);
  assert.equal(body.error.code, 'GlobalStackResourceTypeNotEmulated');
});
