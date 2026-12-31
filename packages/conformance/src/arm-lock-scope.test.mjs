import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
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

test('replacing inline subnets removes only locks on dropped subnets', async t => {
  const { call, group } = await fixture(t);
  const network = group + '/providers/Microsoft.Network/virtualNetworks/net';
  const version = '2023-09-01';
  const put = subnets => call('PUT', network, { location: 'westus2', properties: {
    addressSpace: { addressPrefixes: ['10.1.0.0/16'] }, subnets,
  } }, version);
  const app = { name: 'app', properties: { addressPrefix: '10.1.0.0/24' } };
  const apps = { name: 'apps', properties: { addressPrefix: '10.1.1.0/24' } };
  const removed = network + '/subnets/app';
  const retained = network + '/subnets/apps';
  assert.equal((await put([app, apps])).status, 201);
  for (const scope of [group, network, removed, retained]) {
    assert.equal((await call('PUT', scope + keep, lock('CanNotDelete'))).status, 201);
  }
  assert.equal((await call('DELETE', removed, undefined, version)).status, 409);
  assert.equal((await put([apps])).status, 200);
  assert.equal((await call('GET', removed, undefined, version)).status, 404);
  assert.equal((await call('GET', removed + keep)).status, 404);
  assert.equal((await call('GET', retained + keep)).status, 200);
  assert.equal((await put([])).status, 200);
  assert.deepEqual((await call('GET', group + locks)).body.value.map(item => item.id).sort(),
    [group + keep, network + keep].sort());
});

test('replacing inline agent pools removes the dropped pool lock', async t => {
  const { call, group } = await fixture(t);
  const cluster = group + '/providers/Microsoft.ContainerService/managedClusters/orders';
  const put = agentPoolProfiles => call('PUT', cluster, {
    location: 'westus2', identity: { type: 'SystemAssigned' }, properties: { dnsPrefix: 'orders', agentPoolProfiles },
  }, '2024-02-01');
  const pool = { name: 'system', mode: 'System', count: 1, vmSize: 'Standard_DS2_v2' };
  const path = cluster + '/agentPools/user' + keep;
  assert.equal((await put([pool, { ...pool, name: 'user', mode: 'User' }])).status, 201);
  assert.equal((await call('PUT', path, lock('CanNotDelete'))).status, 201);
  assert.equal((await put([pool])).status, 200);
  assert.equal((await call('GET', path)).status, 404);
});

test('bulk subnet removal visits each management lock at most once', () => {
  const store = new ResourceStore();
  const put = subnets => store.putResource({
    subscriptionId: store.subscriptionId, resourceGroupName: 'scope',
    providerNamespace: 'Microsoft.Network', typePath: 'virtualNetworks/net',
    capability: capabilityForResourceType('Microsoft.Network/virtualNetworks'),
    body: { properties: { subnets } },
  });
  const subnets = Array.from({ length: 32 }, (_, i) => ({
    name: 'subnet' + i, properties: { addressPrefix: `10.1.${i}.0/24` },
  }));
  const network = put(subnets).resource;
  const unrelated = network.id + 'other' + keep;
  const locks = store.managementLocks;
  for (const id of [unrelated, ...subnets.map(({ name }) => network.id + '/subnets/' + name + keep)]) {
    locks.set(id.toLowerCase(), { id, name: 'keep', ...lock('CanNotDelete') });
  }
  const count = locks.size;
  let visits = 0;
  locks.keys = function* () {
    for (const id of Map.prototype.keys.call(this)) {
      visits++;
      yield id;
    }
  };
  put([]);
  assert.ok(visits <= count, `Visited ${visits} keys for ${count} locks`);
  assert.deepEqual([...locks.values()].map(item => item.id), [unrelated]);
});

test('replacing Static Web App settings preserves their delete lock', async t => {
  const { call, group } = await fixture(t);
  const site = group + '/providers/Microsoft.Web/staticSites/orders';
  const settings = site + '/config/appsettings';
  const version = '2023-12-01';
  assert.equal((await call('PUT', site, { location: 'westus2', sku: { name: 'Free' }, properties: {} }, version)).status, 200);
  assert.equal((await call('PUT', settings, { properties: { MODE: 'a' } }, version)).status, 200);
  assert.equal((await call('PUT', settings + keep, lock('CanNotDelete'))).status, 201);
  assert.equal((await call('DELETE', settings, undefined, version)).status, 409);
  const updated = await call('PUT', settings, { properties: { MODE: 'b' } }, version);
  assert.equal(updated.status, 200);
  assert.equal(updated.body.id, settings);
  assert.equal((await call('GET', settings + keep)).status, 200);
  assert.equal((await call('DELETE', settings, undefined, version)).status, 409);
});
