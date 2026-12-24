import assert from 'node:assert/strict';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

async function client(t, openAiRestrictions) {
  const store = new ResourceStore();
  store.putResourceGroup(store.subscriptionId, 'apps', { location: 'eastus' });
  const server = createArmServer({ store, openAiRestrictions });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/subscriptions/' + store.subscriptionId
    + '/resourceGroups/apps/providers/Microsoft.Resources/deployments/check/validate?api-version=2025-04-01';
  return async (fields = {}, validationLevel = 'Provider') => {
    const account = { type: 'Microsoft.CognitiveServices/accounts', apiVersion: '2024-10-01',
      name: 'demoaccount', kind: 'OpenAI', location: 'East US', sku: { name: 's0' }, properties: {}, ...fields };
    const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      contentVersion: '1.0.0.0', resources: [account] };
    const response = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer globalstack-local-token',
      'content-type': 'application/json' }, body: JSON.stringify({ properties: { template, validationLevel, mode: 'Incremental' } }) });
    const body = await response.json();
    assert.equal(store.resources.size, 0);
    if (response.status === 200) return 'Succeeded';
    assert.equal(response.status, 400);
    assert.equal(body.error.code, 'InvalidTemplateDeployment');
    return body.error.details[0].code;
  };
}

const subscriptionId = '00000000-0000-0000-0000-000000000000';

test('OpenAI eligibility is scoped to the configured handler, subscription and region', async t => {
  const restrictions = [{ subscriptionId, location: 'eastus' }];
  const limited = await client(t, restrictions);
  restrictions[0].location = 'westus';
  const normal = await client(t);
  const other = await client(t, [{ subscriptionId: '11111111-1111-1111-1111-111111111111', location: 'eastus' }]);
  const denied = 'SpecialFeatureOrQuotaIdRequired';
  assert.deepEqual(await Promise.all([limited(), normal(), other()]), [denied, 'Succeeded', 'Succeeded']);
  assert.equal(await limited({ location: 'westus' }), 'Succeeded');
  assert.equal(await limited({ type: 'microsoft.cognitiveservices/accounts' }, 'ProviderNoRbac'), denied);
  assert.equal(await limited({}, 'Template'), 'Succeeded');
  assert.equal(await limited({ kind: 'ContentSafety' }), 'Succeeded');
});

test('only an explicit valid OpenAI SKU reaches the eligibility check after field validation', async t => {
  const check = await client(t, [{ subscriptionId, location: 'eastus' }]);
  assert.equal(await check({ sku: { name: 'F0' } }), 'InvalidSkuId');
  assert.equal(await check({ properties: { publicNetworkAccess: 'invalid' } }), 'InvalidResourceProperties');
  assert.equal(await check({ sku: {} }), 'Succeeded');
  assert.equal(await check({ sku: { name: null } }), 'Succeeded');
});

test('malformed OpenAI restrictions fail at handler creation', () => {
  for (const openAiRestrictions of [false, [{ subscriptionId }], [{ location: 'eastus' }], [{ subscriptionId, location: '*' }]]) {
    assert.throws(() => createArmServer({ openAiRestrictions }), TypeError);
  }
});

test('a restriction in another region leaves the eligible account lifecycle intact', async t => {
  const store = new ResourceStore({ subscriptionId });
  store.putResourceGroup(subscriptionId, 'apps', { location: 'eastus' });
  const server = createArmServer({ store, openAiRestrictions: [{ subscriptionId, location: 'westus' }] });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/subscriptions/' + subscriptionId
    + '/resourceGroups/apps/providers/Microsoft.CognitiveServices/accounts/demoaccount?api-version=2024-10-01';
  const call = (method, body) => fetch(url, { method, body: JSON.stringify(body),
    headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' } });
  const created = await call('PUT', { location: 'eastus', kind: 'OpenAI', sku: { name: 'S0' }, properties: {} });
  assert.ok(created.ok, String(created.status));
  assert.equal((await (await call('GET')).json()).kind, 'OpenAI');
  assert.ok((await call('DELETE')).ok);
  assert.equal((await call('GET')).status, 404);
});

test('OpenAI restrictions apply only to 2024-10-01 preflight and do not block direct writes in the restricted region', async t => {
  const store = new ResourceStore({ subscriptionId });
  store.putResourceGroup(subscriptionId, 'apps', { location: 'eastus' });
  const server = createArmServer({ store, openAiRestrictions: [{ subscriptionId, location: 'eastus' }] });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/subscriptions/' + subscriptionId
    + '/resourceGroups/apps/providers/Microsoft.CognitiveServices/accounts/demoaccount?api-version=2024-10-01';
  const created = await fetch(url, { method: 'PUT',
    headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
    body: JSON.stringify({ location: 'eastus', kind: 'OpenAI', sku: { name: 'S0' }, properties: {} }) });
  assert.ok(created.ok, String(created.status));
  const check = await client(t, [{ subscriptionId, location: 'eastus' }]);
  assert.equal(await check({ apiVersion: '2023-05-01' }), 'Succeeded');
});
