import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const subscription = '00000000-0000-0000-0000-000000000000';
const storage = { location: 'westus2', sku: { name: 'Standard_LRS' }, kind: 'StorageV2' };
const vault = { location: 'westus2', properties: {
  tenantId: subscription, sku: { family: 'A', name: 'standard' }, accessPolicies: [],
} };

for (const [type, version, body, code] of [
  ['Microsoft.Storage/storageAccounts', '2023-05-01', storage, 'StorageAccountAlreadyExists'],
  ['Microsoft.KeyVault/vaults', '2023-07-01', vault, 'VaultAlreadyExists'],
]) {
  test(type + ' reserves names across groups without preventing updates', async t => {
    const store = new ResourceStore();
    for (const group of ['one', 'two']) store.putResourceGroup(subscription, group, { location: 'westus2' });
    const server = createArmServer({ store });
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const base = `http://127.0.0.1:${server.address().port}/subscriptions/${subscription}`;
    const name = 'gsnametest';
    const path = group => `/resourceGroups/${group}/providers/${type}/${name}`;
    const check = '/providers/' + type.split('/')[0] + '/checkNameAvailability';
    const send = (method, route, value) => fetch(base + route + '?api-version=' + version, {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      body: JSON.stringify(value),
    });
    const available = () => send('POST', check, { name, type }).then(r => r.json());
    assert.equal((await available()).nameAvailable, true);
    const results = await Promise.all(['one', 'two'].map(group => send('PUT', path(group), body)));
    const winner = results.findIndex(r => r.ok);
    assert.notEqual(winner, -1);
    const rejected = results[1 - winner];
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).error.code, code);
    assert.equal((await available()).reason, 'AlreadyExists');
    assert.equal(store.resources.size, 1);
    const group = ['one', 'two'][winner];
    assert.ok((await send('PUT', path(group), { ...body, tags: { stage: 'updated' } })).ok);
    assert.equal(store.resources.size, 1);
  });
}
