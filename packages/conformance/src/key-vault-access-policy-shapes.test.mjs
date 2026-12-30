import assert from 'node:assert/strict';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { test } from 'node:test';
import { updatedAccessPolicies } from '../../azure-control-plane/src/key-vault-management.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const tenantId = '00000000-0000-0000-0000-000000000000';
const objectId = '22222222-2222-2222-2222-222222222222';
const policy = permissions => ({ tenantId, objectId, permissions });
const malformed = [{}, 'x', 5, null, [null], ['x'], [policy([])], [policy({ keys: [5] })], [policy({ keys: 'get' })], [policy({ secrets: {} })], [policy('all')]];

test('access policy updates with malformed changes are not applied', () => {
  const existing = [policy({ keys: ['get'] })];
  for (const operation of ['add', 'replace', 'remove']) {
    for (const changes of malformed) assert.equal(updatedAccessPolicies(existing, operation, changes), null, `${operation} ${JSON.stringify(changes)}`);
  }
  assert.deepEqual(updatedAccessPolicies(existing, 'add', [policy({ keys: ['list'], secrets: null })]), [policy({ keys: ['get', 'list'] })]);
  assert.deepEqual(updatedAccessPolicies(existing, 'add', [policy(null)]), existing);
  assert.deepEqual(updatedAccessPolicies(existing, 'remove', [policy(null)]), []);
  assert.deepEqual(updatedAccessPolicies(existing, 'add'), existing);
});

test('a malformed access policy update returns 400 and leaves the vault unchanged', async t => {
  const store = new ResourceStore();
  store.putResourceGroup(store.subscriptionId, 'vault-shapes', { location: 'eastus' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const vault = `/subscriptions/${store.subscriptionId}/resourceGroups/vault-shapes/providers/Microsoft.KeyVault/vaults/kv-shape-check01`;
  const call = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=2023-07-01`, {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const accessPolicies = [policy({ keys: ['get'] })];
  assert.equal((await call('PUT', vault, { location: 'eastus', properties: { tenantId, sku: { family: 'A', name: 'standard' }, accessPolicies } })).status, 200);
  for (const changes of malformed) {
    const result = await call('PUT', `${vault}/accessPolicies/add`, { properties: { accessPolicies: changes } });
    assert.equal(result.status, 400, JSON.stringify(changes));
    assert.equal(result.body.error.code, 'BadRequest', JSON.stringify(changes));
  }
  assert.deepEqual((await call('GET', vault)).body.properties.accessPolicies, accessPolicies);
  assert.equal((await call('PUT', `${vault}/accessPolicies/add`, { properties: { accessPolicies: [policy({ secrets: ['get'] })] } })).status, 200);
});

test('a vault stored with its SKU name as a list still takes a tag PATCH', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store });
  const vault = `/subscriptions/${store.subscriptionId}/resourceGroups/vault-shapes/providers/Microsoft.KeyVault/vaults/kv-shape-check02`, path = `${vault}?api-version=2023-07-01`;
  await call('PUT', `${vault.split('/providers/')[0]}?api-version=2021-04-01`, { location: 'eastus' });
  await call('PUT', path, { location: 'eastus', properties: { tenantId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } });
  for (let read = 0; read < 4; read += 1) await call('GET', path);
  const stored = store.resources.get(vault.toLowerCase());
  store.change(stored, { properties: { ...stored.properties, sku: { family: 'A', name: ['standard'] } } });
  const tagged = await call('PATCH', path, { tags: { team: 'ops' } });
  assert.equal(tagged.status, 200, JSON.stringify(tagged.body));
  assert.deepEqual(store.resources.get(vault.toLowerCase()).properties.sku, { family: 'A', name: ['standard'] });
  assert.equal((await call('PATCH', path, { properties: { sku: { family: 'A', name: ['standard'] } } })).status, 400);
});
