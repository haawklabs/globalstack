import assert from 'node:assert/strict';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';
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

test('a vault called secrets or keys still has the names of its children checked', async t => {
  const store = new ResourceStore();
  const { subscriptionId } = store;
  store.putResourceGroup(subscriptionId, 'east', { location: 'eastus' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const root = `http://127.0.0.1:${server.address().port}/subscriptions/${subscriptionId}/resourceGroups/east/providers/`;
  const send = (method, path, body) => fetch(`${root}${path}?api-version=${path.includes('deployments') ? '2022-09-01' : '2023-07-01'}`,
    { method, headers: { authorization: `Bearer ${localIdentity.accessToken}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const vault = 'Microsoft.KeyVault/vaults/secrets', properties = { value: 'one' };
  assert.ok((await send('PUT', vault, { location: 'eastus', properties: { tenantId: '00000000-0000-0000-0000-000000000001', sku: { family: 'A', name: 'standard' }, accessPolicies: [] } })).ok);
  assert.equal((await send('PUT', `${vault}/secrets/not_valid`, { properties })).status, 404);
  await send('PUT', 'Microsoft.Resources/deployments/names', { properties: { mode: 'Incremental', template: { resources: [
    { type: 'Microsoft.KeyVault/vaults/secrets', apiVersion: '2023-07-01', name: 'secrets/not_valid', properties }] } } });
  const { properties: { error } } = await (await send('GET', 'Microsoft.Resources/deployments/names')).json();
  assert.equal(error.details[0].code, 'BadParameter');
  assert.ok(error.details[0].message.startsWith("The Key Vault resource name 'not_valid' is invalid"));
  assert.equal((await send('GET', `${vault}/secrets/not_valid`)).status, 404);
  assert.ok((await send('PUT', `${vault}/secrets/is-valid`, { properties })).ok);
  const keys = 'Microsoft.KeyVault/vaults/keys';
  assert.ok((await send('PUT', keys, { location: 'eastus', properties: { tenantId: '00000000-0000-0000-0000-000000000001', sku: { family: 'A', name: 'standard' }, accessPolicies: [] } })).ok);
  assert.equal((await send('PUT', `${keys}/keys/not_valid`, { properties: { kty: 'RSA' } })).status, 400);
});
