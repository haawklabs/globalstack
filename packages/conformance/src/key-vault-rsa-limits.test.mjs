import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createDataPlaneContents } from '../../azure-data-plane/src/data-plane-contents.mjs';
import { createKeyVaultRouter, createKeyVaultRouterServer, maxSnapshotPairs } from '../../azure-data-plane/src/key-vault-router.mjs';
import { emulator, provider, send, subscriptionId } from './support/limited-emulator.mjs';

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
  assert.equal((await armKey('fromarm', 3072)).status, 200);
  assert.equal((await read()).json.key.n, first.json.key.n);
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

test('a failed key generation is answered with an error and tried again', async t => {
  const router = createKeyVaultRouter(), server = createKeyVaultRouterServer(router);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  router.registerVault({ vaultName: 'kv' });
  router.createKey({ vaultName: 'kv', keyName: 'k', keySize: 'large', emitHook: false });
  const read = () => send(server.address().port, 'GET', '/keys/k?api-version=7.4', { host: 'kv.vault.azure.net', headers: { authorization: 'Bearer globalstack-local-token' } });
  const failed = await read();
  assert.deepEqual([failed.status, failed.json?.error?.code], [500, 'InternalServerError'], failed.text);
  router.vaults.get('kv').keys.get('k').keySize = 2048;
  assert.equal((await read()).status, 200);
});

test('a pair is made only for a request that needs it, and a snapshot taken before that restores to one pair', async t => {
  const env = await emulator(t), vaultId = provider('Microsoft.KeyVault/vaults/kvshape03');
  await env.ok('PUT', vaultId, '2023-07-01', { location: 'eastus', properties: { tenantId: subscriptionId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } });
  const call = (method, path, body) => env.call('keyVault', method, `${path}?api-version=7.4`, 'kvshape03.vault.azure.net', body);
  for (const name of ['a', 'b', 'c']) await env.ok('PUT', `${vaultId}/keys/${name}`, '2023-07-01', { properties: { kty: 'RSA', keySize: 2048 } });
  const pending = async () => (await call('GET', '/keys')).json.value.filter(item => !item.key.n).length;
  assert.equal(await pending(), 3);
  assert.equal((await call('POST', '/keys/a/rotate', '{}')).status, 405);
  assert.equal((await call('POST', '/keys/a/sign', '{}')).status, 403);
  const removed = await call('DELETE', '/keys/c');
  assert.deepEqual([removed.status, removed.json.key.kty, removed.json.key.n], [200, 'RSA', undefined], removed.text);
  assert.equal(await pending(), 2);

  assert.equal((await env.grader('/snapshots/pending', 'PUT')).status, 201);
  const listed = (await env.grader('/resources')).json;
  const { n } = (await call('GET', '/keys/a')).json.key;
  assert.ok(n);
  assert.equal(await pending(), 1);
  assert.deepEqual((await env.grader('/resources')).json, listed);
  for (let round = 0; round < 2; round += 1) {
    assert.equal((await env.grader('/snapshots/pending/restore', 'POST')).status, 200);
    assert.equal(await pending(), 2);
    assert.equal((await call('GET', '/keys/a')).json.key.n, n);
  }
  // `b` was first used after a restore; later restores keep that pair too.
  const later = (await call('GET', '/keys/b')).json.key.n;
  assert.equal((await env.grader('/snapshots/pending/restore', 'POST')).status, 200);
  assert.equal((await call('GET', '/keys/b')).json.key.n, later);
});

test('two snapshots, a deleted key and a reset', async t => {
  const env = await emulator(t), vaultId = provider('Microsoft.KeyVault/vaults/kvshape04');
  await env.ok('PUT', vaultId, '2023-07-01', { location: 'eastus', properties: { tenantId: subscriptionId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } });
  await env.ok('PUT', `${vaultId}/keys/k`, '2023-07-01', { properties: { kty: 'RSA', keySize: 2048 } });
  const key = method => env.call('keyVault', method, '/keys/k?api-version=7.4', 'kvshape04.vault.azure.net');
  const grader = async (path, method) => { const answer = await env.grader(path, method); assert.ok(answer.status < 300, answer.text); };
  await grader('/snapshots/one', 'PUT');
  await grader('/snapshots/two', 'PUT');
  const { n } = (await key('GET')).json.key;
  assert.equal((await key('DELETE')).status, 200);
  for (const name of ['one', 'two']) {
    await grader(`/snapshots/${name}/restore`, 'POST');
    assert.equal((await key('GET')).json.key.n, n, name);
  }
  await grader('/snapshots/one', 'DELETE');
  await grader('/reset', 'POST');
  assert.equal((await key('GET')).status, 404);
  await grader('/snapshots/two/restore', 'POST');
  assert.equal((await key('GET')).json.key.n, n);
});

test('a pair is held by its key and the snapshots that need it, and by nothing else', async () => {
  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc');
  const freed = async reference => {
    for (let attempt = 0; attempt < 20 && reference.deref(); attempt += 1) { await new Promise(resolve => setImmediate(resolve)); collect(); }
    return reference.deref() === undefined;
  };
  const world = () => { const router = createKeyVaultRouter(); router.registerVault({ vaultName: 'kv' }); return router; };
  const keyOf = (router, name = 'k') => router.vaults.get('kv').keys.get(name);
  const restore = snapshot => {
    const router = world();
    createDataPlaneContents({ keyVaultRouter: router }).import(snapshot.contents);
    router.restorePendingPairs(snapshot.pairs);
    return router;
  };
  const capture = router => ({ contents: JSON.parse(JSON.stringify(createDataPlaneContents({ keyVaultRouter: router }).export())), pairs: router.pendingPairs() });
  const generated = async (router, name) => { await router.ensureKeyMaterial(keyOf(router, name)); return keyOf(router, name).publicKey.export({ format: 'jwk' }).n; };

  let live = world();
  live.createKey({ vaultName: 'kv', keyName: 'k', emitHook: false });
  const snapshots = new Map([['one', capture(live)], ['two', capture(live)]]);
  const n = await generated(live), pair = new WeakRef(keyOf(live).privateKey);
  live.removeKey({ vaultName: 'kv', keyName: 'k' });
  assert.equal(await freed(pair), false);
  snapshots.delete('one');
  live = restore(snapshots.get('two'));
  assert.equal(await generated(live), n);
  // Another router that loads the same contents shares nothing.
  const other = world();
  createDataPlaneContents({ keyVaultRouter: other }).import(snapshots.get('two').contents);
  assert.notEqual(await generated(other), n);
  // A replaced snapshot and a reset let go of it.
  snapshots.set('two', capture(world()));
  assert.equal(await freed(pair), false);
  live = world();
  assert.equal(await freed(pair), true);

  // Without a snapshot, deleting the key is enough, also for the pair made last.
  live.createKey({ vaultName: 'kv', keyName: 'alone', emitHook: false });
  await generated(live, 'alone');
  const alone = new WeakRef(keyOf(live, 'alone').privateKey);
  live.removeKey({ vaultName: 'kv', keyName: 'alone' });
  assert.equal(await freed(alone), true);

  for (let index = 0; index < maxSnapshotPairs + 5; index += 1) live.createKey({ vaultName: 'kv', keyName: `p${index}`, emitHook: false });
  const warnings = [], pending = live.pendingPairs(message => warnings.push(message));
  assert.equal(pending.size, maxSnapshotPairs);
  assert.ok([...pending.values()].every(slot => slot.pair === null));
  assert.match(warnings.join(), /^5 Key Vault keys/);
});
