import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';

async function fixture(t) {
  const store = new ResourceStore();
  store.putResourceGroup(store.subscriptionId, 'scope', { location: 'westus2' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const sub = '/subscriptions/' + store.subscriptionId;
  const group = sub + '/resourceGroups/scope';
  const account = group + '/providers/Microsoft.Storage/storageAccounts/locktest';
  const call = async (method, path, body, version = '2020-05-01') => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + path + '?api-version=' + version, {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text && JSON.parse(text) };
  };
  const created = await call('PUT', account, { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' } }, '2023-05-01');
  assert.ok(created.status < 300, JSON.stringify(created));
  for (let attempt = 0; attempt < 6; attempt++) {
    const state = await call('GET', account, undefined, '2023-05-01');
    if (state.body.properties?.provisioningState === 'Succeeded') return { call, sub, group, account, store };
  }
  assert.fail('Storage account failed to finish provisioning');
}
const locks = '/providers/Microsoft.Authorization/locks';
const keep = locks + '/keep';
const lock = level => ({ properties: { level } });

test('management locks block direct, inherited and containing group deletes and survive restore', async t => {
  const { call, group, sub, account, store } = await fixture(t);
  assert.equal((await call('PUT', group + keep, lock('ReadOnly'), '2099-01-01')).status, 400);
  const invalid = await call('PUT', group + keep, lock('Unknown'));
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, 'InvalidRequestContent');
  assert.match(invalid.body.error.message, /Path 'properties.level', line 1, position 32/);
  assert.equal((await call('PUT', account + keep, lock('CanNotDelete'))).status, 201);
  const saved = serializeState(store);
  assert.equal((await call('DELETE', account + keep)).status, 200);
  assert.equal((await call('DELETE', account + keep)).status, 204);
  assert.equal((await call('GET', account + keep)).body.error.code, 'LockNotFound');
  restoreState(store, saved);
  assert.equal((await call('GET', account + keep)).body.properties.level, 'CanNotDelete');
  assert.equal((await call('GET', group + locks)).body.value.length, 1);
  for (const path of [account, group]) {
    const result = await call('DELETE', path, undefined, '2023-05-01');
    assert.equal(result.status, 409);
    assert.deepEqual(result.body.error, { code: 'ScopeLocked', message: "The scope '" + path +
      "' cannot perform delete operation because following scope(s) are locked: '" + account + "'. Please remove the lock and try again." });
  }
  assert.equal((await call('PUT', account + keep, lock('ReadOnly'))).status, 200);
  assert.equal((await call('PATCH', account, { tags: {} }, '2023-05-01')).status, 409);
  assert.equal((await call('POST', account + '/listKeys', {}, '2023-05-01')).status, 409);
  assert.equal((await call('GET', account, undefined, '2023-05-01')).status, 200);
  await call('DELETE', account + keep);
  for (const path of [group, sub]) {
    assert.equal((await call('PUT', path + keep, lock('CanNotDelete'))).status, 201);
    assert.equal((await call('DELETE', account, undefined, '2023-05-01')).status, 409);
    await call('DELETE', path + keep);
  }
  assert.ok((await call('DELETE', account, undefined, '2023-05-01')).status < 300);
});

test('ARM templates can lock an existing storage account', async t => {
  const { call, group, account } = await fixture(t);
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [{ type: 'Microsoft.Authorization/locks', name: 'keep',
      scope: account, apiVersion: '2020-05-01', ...lock('CanNotDelete') }] };
  const result = await call('PUT', group + '/providers/Microsoft.Resources/deployments/test',
    { properties: { mode: 'Incremental', template } }, '2022-09-01');
  assert.ok(result.status < 300, JSON.stringify(result));
  assert.equal((await call('GET', account + keep)).status, 200, JSON.stringify(result));
});

test('overlapping scopes enforce the strongest level without affecting sibling groups', async t => {
  const { call, group, account } = await fixture(t);
  await call('PUT', group + keep, lock('ReadOnly'));
  await call('PUT', account + keep, lock('CanNotDelete'));
  assert.equal((await call('PATCH', account, { tags: {} }, '2023-05-01')).status, 409);
  assert.equal((await call('PUT', group + '2', { location: 'westus2' }, '2021-04-01')).status, 201);
  await call('DELETE', group + keep);
  const updated = await call('PATCH', account, { tags: {} }, '2023-05-01');
  assert.ok(updated.status < 300, JSON.stringify(updated));
  assert.equal((await call('DELETE', account, undefined, '2023-05-01')).status, 409);
});

test('a subscription deployment creates a lock above existing resource groups', async t => {
  const { call, sub, group } = await fixture(t);
  const template = { $schema: 'https://schema.management.azure.com/schemas/2018-05-01/subscriptionDeploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [{ type: 'Microsoft.Authorization/locks', name: 'keep',
      apiVersion: '2020-05-01', ...lock('CanNotDelete') }] };
  const result = await call('PUT', sub + '/providers/Microsoft.Resources/deployments/guard',
    { location: 'westus2', properties: { mode: 'Incremental', template } }, '2022-09-01');
  assert.ok(result.status < 300, JSON.stringify(result));
  assert.equal((await call('GET', sub + keep)).status, 200, JSON.stringify(result));
  assert.equal((await call('DELETE', group, undefined, '2021-04-01')).status, 409);
});

test('template writes respect a resource lock even when the deployment itself is outside its scope', async t => {
  const { call, group, account } = await fixture(t);
  assert.equal((await call('PUT', account + keep, lock('ReadOnly'))).status, 201);
  const template = { contentVersion: '1.0.0.0', resources: [{ type: 'Microsoft.Storage/storageAccounts',
    name: 'locktest', apiVersion: '2023-05-01', location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' },
    tags: { applied: 'yes' } }] };
  const path = group + '/providers/Microsoft.Resources/deployments/blocked';
  const result = await call('PUT', path,
    { properties: { mode: 'Incremental', template } }, '2022-09-01');
  assert.equal(result.body.properties.provisioningState, 'Accepted');
  const saved = await call('GET', path, undefined, '2022-09-01');
  assert.match(JSON.stringify(saved.body.properties.error), /ScopeLocked/);
  assert.equal((await call('GET', account, undefined, '2023-05-01')).body.tags?.applied, undefined);
});
