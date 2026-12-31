import assert from 'node:assert/strict';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createReplayTransport } from './arm-replay-transport.mjs';

async function setup(t) {
  const subscription = '00000000-0000-0000-0000-000000000000';
  const store = new ResourceStore();
  store.putResourceGroup(subscription, 'ai-group', { location: 'swedencentral' });
  const server = createArmServer({ store });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); });
  const request = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=2024-10-01`, {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const accounts = `/subscriptions/${subscription}/resourceGroups/ai-group/providers/Microsoft.CognitiveServices/accounts`;
  const openai = await request('PUT', `${accounts}/aoai1`, { location: 'swedencentral', kind: 'OpenAI', sku: { name: 'S0' }, properties: { customSubDomainName: 'aoai1' } });
  assert.ok([200, 201].includes(openai.status));
  return { request, accounts };
}

// Expected shapes and error bodies follow the Azure capture of 2026-11-18.
test('Cognitive Services accounts and deployments follow captured Azure contracts', async t => {
  const { request, accounts } = await setup(t);
  const read = await request('GET', `${accounts}/aoai1`);
  assert.equal(read.body.kind, 'OpenAI');
  assert.equal(read.body.properties.endpoint, 'https://aoai1.openai.azure.com/');
  assert.equal(read.body.properties.endpoints['OpenAI Language Model Instance API'], 'https://aoai1.openai.azure.com/');
  const safety = await request('PUT', `${accounts}/cs1`, { location: 'swedencentral', kind: 'ContentSafety', sku: { name: 'F0' }, properties: { customSubDomainName: 'cs1' } });
  assert.ok([200, 201].includes(safety.status));
  assert.equal((await request('GET', `${accounts}/cs1`)).body.properties.endpoint, 'https://cs1.cognitiveservices.azure.com/');
  const unsupportedKind = await request('PUT', `${accounts}/speech1`, { location: 'swedencentral', kind: 'SpeechServices', sku: { name: 'S0' } });
  assert.equal(unsupportedKind.status, 400);

  const deployment = await request('PUT', `${accounts}/aoai1/deployments/embed`, { sku: { name: 'GlobalStandard', capacity: 10 },
    properties: { model: { format: 'OpenAI', name: 'text-embedding-3-small', version: '1' }, versionUpgradeOption: 'NoAutoUpgrade' } });
  assert.ok([200, 201].includes(deployment.status));
  const got = await request('GET', `${accounts}/aoai1/deployments/embed`);
  assert.equal(got.body.properties.provisioningState, 'Succeeded'); assert.equal(got.body.properties.currentCapacity, 10);
  assert.equal(got.body.properties.raiPolicyName, 'Microsoft.DefaultV2'); assert.equal(got.body.sku.name, 'GlobalStandard');
  const bad = await request('PUT', `${accounts}/aoai1/deployments/bad`, { sku: { name: 'GlobalStandard', capacity: 1 },
    properties: { model: { format: 'OpenAI', name: 'no-such-model', version: '1' } } });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body.error, { code: 'DeploymentModelNotSupported',
    message: "The model 'Format:OpenAI,Name:no-such-model,Version:1' of account deployment is not supported." });
  assert.equal((await request('GET', `${accounts}/aoai1/deployments`)).body.value.length, 1);
  const keys = await request('POST', `${accounts}/aoai1/listKeys`);
  assert.equal(keys.status, 200); assert.match(keys.body.key1, /^[a-f0-9]{64}$/); assert.notEqual(keys.body.key1, keys.body.key2);
  assert.equal((await request('POST', `${accounts}/missing/listKeys`)).status, 404);
  await request('PUT', `${accounts}/aoai2`, { location: 'swedencentral', kind: 'OpenAI', sku: { name: 'S0' }, properties: { customSubDomainName: 'aoai2', disableLocalAuth: true } });
  const refused = await request('POST', `${accounts}/aoai2/listKeys`);
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, 'BadRequest');
});

test('local deployments infer the only supported version and preserve it after a refused update', async t => {
  const { request, accounts } = await setup(t);
  const model = { format: 'OpenAI', name: 'text-embedding-3-small', version: '1' };
  const path = `${accounts}/aoai1/deployments/implicit`;
  const put = name => request('PUT', path, { sku: { name: 'GlobalStandard', capacity: 10 }, properties: { model: { format: 'OpenAI', name } } });
  assert.ok([200, 201].includes((await put(model.name)).status));
  const unknown = await put('no-such-model');
  assert.equal(unknown.status, 400);
  assert.doesNotMatch(unknown.body.error.message, /undefined/);
  assert.deepEqual((await request('GET', path)).body.properties.model, model);
});

test('purge refuses a live account and has no work after deletion', async () => {
  const store = new ResourceStore();
  store.putResourceGroup(store.subscriptionId, 'ai-group', { location: 'swedencentral' });
  const call = createReplayTransport({ store });
  const account = `/subscriptions/${store.subscriptionId}/resourceGroups/ai-group/providers/Microsoft.CognitiveServices/accounts/aoai1?api-version=2024-10-01`;
  const purge = `/subscriptions/${store.subscriptionId}/providers/Microsoft.CognitiveServices/locations/swedencentral/resourceGroups/ai-group/deletedAccounts/aoai1?api-version=2026-03-01`;
  await call('PUT', account, { location: 'swedencentral', kind: 'OpenAI', sku: { name: 'S0' } });
  const before = structuredClone([...store.resources]);
  async function checkMissing() {
    const read = await call('GET', purge);
    assert.equal(read.status, 404);
    assert.equal(read.body.error.code, 'ResourceNotFound');
  }
  await checkMissing();
  assert.equal((await call('DELETE', purge)).status, 409);
  assert.deepEqual([...store.resources], before);
  await call('DELETE', account);
  const result = await call('DELETE', purge);
  assert.equal(result.status, 204);
  assert.equal(result.body, null);
  await checkMissing();
});

test('a custom subdomain belongs to one account until that account is deleted', async t => {
  const { request, accounts } = await setup(t);
  const put = (name, properties, kind = 'OpenAI') => request('PUT', `${accounts}/${name}`, { location: 'swedencentral', kind, sku: { name: 'S0' }, properties });
  for (const kind of ['OpenAI', 'ContentSafety']) {
    const refused = await put('second', { customSubDomainName: 'AOAI1' }, kind);
    assert.deepEqual([refused.status, refused.body.error.code], [409, 'Conflict']);
    assert.match(refused.body.error.message, /'AOAI1'/);
  }
  assert.equal((await request('GET', `${accounts}/second`)).status, 404);
  for (const customSubDomainName of ['aoai1', 'AOAI1']) assert.equal((await put('aoai1', { customSubDomainName, publicNetworkAccess: 'Disabled' })).status, 200);
  assert.equal((await put('second', { customSubDomainName: 'second' })).status, 201);
  assert.equal((await put('second', { customSubDomainName: 'aoai1' })).status, 409);
  assert.equal((await put('second', {})).status, 200);
  await request('DELETE', `${accounts}/aoai1`);
  assert.equal((await put('third', { customSubDomainName: 'aoai1' })).status, 201);
  // An account that names no subdomain is not refused for its own name.
  assert.equal((await put('aoai1', {})).status, 201);
});

test('a taken custom subdomain is refused in a template deployment and after a state restore', async () => {
  const store = new ResourceStore(), group = `/subscriptions/${store.subscriptionId}/resourceGroups/ai-group`;
  store.putResourceGroup(store.subscriptionId, 'ai-group', { location: 'swedencentral' });
  const version = 'api-version=2024-10-01', account = name => `${group}/providers/Microsoft.CognitiveServices/accounts/${name}?${version}`;
  const body = customSubDomainName => ({ location: 'swedencentral', kind: 'OpenAI', sku: { name: 'S0' }, properties: { customSubDomainName } });
  const call = createReplayTransport({ store });
  assert.equal((await call('PUT', account('first'), body('shared'))).status, 201);
  const first = (await call('GET', account('first'))).body;
  const deployment = `${group}/providers/Microsoft.Resources/deployments/taken?api-version=2022-09-01`;
  const deploy = name => call('PUT', deployment, { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [{ type: 'Microsoft.CognitiveServices/accounts', apiVersion: '2024-10-01', name, ...body('SHARED') }] } } });
  await deploy('second');
  const failed = (await call('GET', deployment)).body.properties;
  assert.equal(failed.provisioningState, 'Failed');
  assert.match(JSON.stringify(failed.error), /"Conflict".*'SHARED' is already used by another account/);
  assert.equal((await call('GET', account('second'))).status, 404);
  assert.deepEqual((await call('GET', account('first'))).body, first);
  await deploy('first');
  assert.equal((await call('GET', deployment)).body.properties.provisioningState, 'Succeeded', 'the account keeps its own name');

  const document = (await call('GET', '/_globalstack/state')).body;
  const restored = createReplayTransport({ store: new ResourceStore() });
  assert.equal((await restored('PUT', '/_globalstack/state', document)).status, 200);
  const refused = await restored('PUT', account('second'), body('Shared'));
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'Conflict']);
  assert.equal((await restored('PUT', account('first'), body('shared'))).status, 200);
  await restored('DELETE', account('first'));
  assert.equal((await restored('PUT', account('second'), body('shared'))).status, 201);
});
