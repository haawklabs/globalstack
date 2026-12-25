import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createKeyVaultRouter } from '../../azure-data-plane/src/key-vault-router.mjs';
import { emulator, provider, subscriptionId } from './support/limited-emulator.mjs';

test('RSA key sizes Azure Key Vault does not offer, and key creation off the event loop', async t => {
  const env = await emulator(t);
  const vaultId = provider('Microsoft.KeyVault/vaults/kvshape02'), vault = 'kvshape02.vault.azure.net';
  await env.ok('PUT', vaultId, '2023-07-01', { location: 'eastus', properties: { tenantId: subscriptionId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } });
  const create = (name, key_size) => env.call('keyVault', 'POST', `/keys/${name}/create?api-version=7.4`, vault, JSON.stringify({ kty: 'RSA', key_size }));
  for (const size of [8192, 16384, 2049, 1024, 0, -2048, 2048.5, '2048', null]) {
    const refused = await create('refused', size);
    assert.deepEqual([refused.status, refused.json?.error?.code], [400, 'BadParameter'], `${size}: ${refused.text}`);
  }
  const armKey = (name, keySize) => env.arm('PUT', `${vaultId}/keys/${name}`, '2023-07-01', { properties: { kty: 'RSA', keySize } });
  for (const size of [8192, 16384]) assert.equal((await armKey('refused', size)).status, 400);
  assert.equal((await env.call('keyVault', 'GET', '/keys/refused?api-version=7.4', vault)).status, 404);
  await env.healthy('refused key sizes');

  let open = 4;
  const creations = Array.from({ length: open }, (_, index) => create(`k${index}`, 4096).finally(() => { open -= 1; }));
  while ((await env.grader('/summary')).json.activity.inFlight < 4) assert.ok(open > 0, 'the grader answered only after every key was made');
  assert.ok(open > 0, 'the grader answered only after every key was made');
  const bits = key => Buffer.from(key.n, 'base64url').length * 8;
  for (const made of await Promise.all(creations)) assert.deepEqual([made.status, bits(made.json.key)], [200, 4096]);
  for (const size of [2048, 3072]) assert.equal(bits((await create(`k${size}`, size)).json.key), size);

  assert.equal((await armKey('fromarm', 3072)).status, 201);
  // The management API and a template reach the same key creation.
  const armSizes = Array.from({ length: 6 }, (_, index) => `arm${index}`);
  for (const made of await Promise.all(armSizes.map(name => armKey(name, 4096)))) assert.equal(made.status, 201, made.text);
  const template = (name, keySizes) => env.arm('PUT', provider(`Microsoft.Resources/deployments/${name}`), '2022-09-01', { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: keySizes.map((keySize, index) => ({ type: 'Microsoft.KeyVault/vaults/keys', apiVersion: '2023-07-01', name: `kvshape02/${name}${index}`, properties: { kty: 'RSA', keySize } })) } } });
  const settled = async name => {
    for (;;) {
      const { json } = await env.arm('GET', provider(`Microsoft.Resources/deployments/${name}`), '2022-09-01');
      if (json.error || ['Succeeded', 'Failed'].includes(json.properties.provisioningState)) return json.properties?.provisioningState ?? json.error.code;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  for (const size of [8192, 16384]) {
    const name = `tpl${size}`, answer = await template(name, [size]);
    if (answer.status < 300) assert.equal(await settled(name), 'Failed'); else assert.equal(answer.status, 400, answer.text);
    assert.equal((await env.call('keyVault', 'GET', `/keys/${name}0?api-version=7.4`, vault)).status, 404);
  }
  assert.ok((await template('tpl4096', Array(20).fill(4096))).status < 300);
  await env.healthy('a template with twenty 4096-bit keys');
  assert.equal(await settled('tpl4096'), 'Succeeded');
  let reading = true;
  const armRead = Promise.all(['arm0', 'arm1', 'tpl40960', 'tpl40961'].map(name => env.call('keyVault', 'GET', `/keys/${name}?api-version=7.4`, vault))).finally(() => { reading = false; });
  while ((await env.grader('/summary')).json.activity.inFlight < 4) assert.ok(reading, 'the grader answered only after every key was made');
  for (const made of await armRead) assert.deepEqual([made.status, bits(made.json.key)], [200, 4096]);

  const read = () => env.call('keyVault', 'GET', '/keys/fromarm?api-version=7.4', vault);
  const [first, second] = await Promise.all([read(), read()]);
  assert.equal(bits(first.json.key), 3072);
  assert.equal(first.json.key.n, second.json.key.n);
});

test('a key made through the management API gets one RSA pair, on first use', async () => {
  const router = createKeyVaultRouter();
  router.registerVault({ vaultName: 'kv' });
  router.createKey({ vaultName: 'kv', keyName: 'k', emitHook: false });
  const key = router.vaults.get('kv').keys.get('k');
  assert.equal(key.privateKey, null);
  await Promise.all([router.ensureKeyMaterial(key), router.ensureKeyMaterial(key)]);
  const { privateKey } = key;
  await router.ensureKeyMaterial(key);
  assert.equal(key.privateKey, privateKey);
  // A size only an old state file can hold fails for that key alone.
  router.createKey({ vaultName: 'kv', keyName: 'odd', keySize: 'large', emitHook: false });
  router.createKey({ vaultName: 'kv', keyName: 'next', emitHook: false });
  const { keys } = router.vaults.get('kv');
  await assert.rejects(router.ensureKeyMaterial(keys.get('odd')));
  await router.ensureKeyMaterial(keys.get('next'));
  assert.ok(keys.get('next').privateKey);
});
