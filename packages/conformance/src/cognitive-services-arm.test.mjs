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
