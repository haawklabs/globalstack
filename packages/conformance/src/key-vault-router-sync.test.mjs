import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { createDataPlaneContents } from '../../azure-data-plane/src/data-plane-contents.mjs';
import { createKeyVaultRouter, createKeyVaultRouterServer } from '../../azure-data-plane/src/key-vault-router.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';

function httpJson(port, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      hostname: '127.0.0.1',
      port,
      path,
      method,
      headers: {
        host: 'vaultsync.vault.azure.net',
        authorization: 'Bearer globalstack-local-token',
        'content-type': 'application/json',
        ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        text += chunk;
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: text ? JSON.parse(text) : null,
        });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('key vault data-plane secret lifecycle stays in sync with ARM resource store', async () => {
  const store = new ResourceStore();
  const subscriptionId = '00000000-0000-0000-0000-000000000000';
  const resourceGroupName = 'rg-kv-sync';
  const secretCapability = capabilityForResourceType('Microsoft.KeyVault/vaults/secrets');
  const router = createKeyVaultRouter({
    onSecretSet({ vaultName, secretName, value, contentType, tags, attributes }) {
      store.putResource({
        subscriptionId,
        resourceGroupName,
        providerNamespace: 'Microsoft.KeyVault',
        typePath: `vaults/${vaultName}/secrets/${secretName}`,
        body: {
          properties: {
            value,
            ...(contentType ? { contentType } : {}),
            ...(attributes ? { attributes } : {}),
          },
          ...(tags ? { tags } : {}),
        },
        apiVersion: '2023-07-01',
        capability: secretCapability,
      });
    },
    onSecretDelete({ vaultName, secretName }) {
      store.deleteResource({
        subscriptionId,
        resourceGroupName,
        providerNamespace: 'Microsoft.KeyVault',
        typePath: `vaults/${vaultName}/secrets/${secretName}`,
      });
    },
  });
  router.registerVault({
    vaultName: 'vaultsync',
    vaultUri: 'https://vaultsync.vault.azure.net/',
    subscriptionId,
    resourceGroupName,
  });

  const server = createKeyVaultRouterServer(router);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const put = await httpJson(port, 'PUT', '/secrets/test-secret?api-version=7.5', {
      value: 'super-secret',
      contentType: 'text/plain',
    });
    assert.equal(put.status, 200);

    const stored = store.getResource({
      subscriptionId,
      resourceGroupName,
      providerNamespace: 'Microsoft.KeyVault',
      typePath: 'vaults/vaultsync/secrets/test-secret',
    });
    assert.ok(stored);
    assert.equal(stored.name, 'vaultsync/test-secret');
    assert.equal(stored.properties.value, 'super-secret');

    const del = await httpJson(port, 'DELETE', '/secrets/test-secret?api-version=7.5');
    assert.equal(del.status, 200);

    const afterDelete = store.getResource({
      subscriptionId,
      resourceGroupName,
      providerNamespace: 'Microsoft.KeyVault',
      typePath: 'vaults/vaultsync/secrets/test-secret',
    });
    assert.equal(afterDelete, null);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('key vault data-plane missing bearer token returns a bearer challenge', async () => {
  const router = createKeyVaultRouter();
  router.registerVault({
    vaultName: 'vaultsync',
    vaultUri: 'https://vaultsync.vault.azure.net/',
  });
  const server = createKeyVaultRouterServer(router);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const response = await httpJson(port, 'GET', '/secrets/test-secret?api-version=7.5', undefined, {
      authorization: '',
    });
    assert.equal(response.status, 401);
    const challenge = String(response.headers['www-authenticate'] ?? '');
    assert.match(challenge, /^Bearer /);
    assert.match(challenge, /resource="https:\/\/vault\.azure\.net"/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('key vault data-plane RSA operations use the local crypto backend', async () => {
  const router = createKeyVaultRouter();
  router.registerVault({
    vaultName: 'vaultsync',
    vaultUri: 'https://vaultsync.vault.azure.net/',
  });
  const server = createKeyVaultRouterServer(router);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const createSigningKey = await httpJson(port, 'POST', '/keys/signing-key/create?api-version=7.5', {
      kty: 'RSA',
      key_size: 2048,
      key_ops: ['sign', 'verify'],
    });
    assert.equal(createSigningKey.status, 200);

    const digest = Buffer.from('payload-to-sign').toString('base64url');
    const sign = await httpJson(port, 'POST', '/keys/signing-key/sign?api-version=7.5', {
      alg: 'RS256',
      value: digest,
    });
    assert.equal(sign.status, 200);
    assert.ok(sign.body.value);

    const verify = await httpJson(port, 'POST', '/keys/signing-key/verify?api-version=7.5', {
      alg: 'RS256',
      digest,
      value: sign.body.value,
    });
    assert.equal(verify.status, 200);
    assert.equal(verify.body.value, true);

    const createWrapKey = await httpJson(port, 'POST', '/keys/wrap-key/create?api-version=7.5', {
      kty: 'RSA',
      key_size: 2048,
      key_ops: ['wrapKey', 'unwrapKey'],
    });
    assert.equal(createWrapKey.status, 200);

    const secretMaterial = Buffer.from('secret-material').toString('base64url');
    const wrap = await httpJson(port, 'POST', '/keys/wrap-key/wrapkey?api-version=7.5', {
      alg: 'RSA-OAEP-256',
      value: secretMaterial,
    });
    assert.equal(wrap.status, 200);
    assert.ok(wrap.body.value);

    const unwrap = await httpJson(port, 'POST', '/keys/wrap-key/unwrapkey?api-version=7.5', {
      alg: 'RSA-OAEP-256',
      value: wrap.body.value,
    });
    assert.equal(unwrap.status, 200);
    assert.equal(Buffer.from(unwrap.body.value, 'base64url').toString('utf8'), 'secret-material');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('secret writes validate the name and distinguish an empty string from a missing value', async t => {
  const router = createKeyVaultRouter();
  router.registerVault({ vaultName: 'vaultsync' });
  const server = createKeyVaultRouterServer(router);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const call = (method, name, body) => httpJson(server.address().port, method, '/secrets/' + name + '?api-version=7.4', body);
  for (const name of ['bad_name', 'bad.name', 'x'.repeat(128)]) {
    const result = await call('PUT', name, { value: 'sample' });
    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, 'BadParameter');
  }
  for (const body of [{}, { value: null }]) assert.equal((await call('PUT', 'sample', body)).status, 400);
  assert.deepEqual((await call('GET', 'sample/versions')).body.value, []);
  assert.equal((await call('GET', 'sample')).status, 404);
  assert.equal((await call('PUT', 'sample', { value: '' })).status, 200);
  assert.equal((await call('GET', 'sample')).body.value, '');
  assert.equal((await call('GET', 'sample/versions')).body.value.length, 1);
});

test('key vault data-plane secret versions and recoverable delete use local version store', async () => {
  const router = createKeyVaultRouter();
  router.registerVault({
    vaultName: 'vaultsync',
    vaultUri: 'https://vaultsync.vault.azure.net/',
  });
  const server = createKeyVaultRouterServer(router);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const first = await httpJson(port, 'PUT', '/secrets/versioned?api-version=7.5', {
      value: 'first',
      tags: { slot: 'blue' },
    });
    assert.equal(first.status, 200);
    const firstVersion = first.body.id.split('/').at(-1);

    const second = await httpJson(port, 'PUT', '/secrets/versioned?api-version=7.5', {
      value: 'second',
      contentType: 'text/plain',
      tags: { slot: 'green' },
    });
    assert.equal(second.status, 200);
    const secondVersion = second.body.id.split('/').at(-1);
    assert.notEqual(secondVersion, firstVersion);

    const readFirst = await httpJson(port, 'GET', `/secrets/versioned/${firstVersion}?api-version=7.5`);
    assert.equal(readFirst.status, 200);
    assert.equal(readFirst.body.value, 'first');
    assert.equal(readFirst.body.tags.slot, 'blue');

    const versions = await httpJson(port, 'GET', '/secrets/versioned/versions?api-version=7.5');
    assert.equal(versions.status, 200);
    assert.deepEqual(
      versions.body.value.map(item => item.id.split('/').at(-1)).sort(),
      [firstVersion, secondVersion].sort(),
    );

    const deleted = await httpJson(port, 'DELETE', '/secrets/versioned?api-version=7.5');
    assert.equal(deleted.status, 200);
    assert.ok(deleted.body.recoveryId.endsWith('/deletedsecrets/versioned'));

    const missingAfterDelete = await httpJson(port, 'GET', '/secrets/versioned?api-version=7.5');
    assert.equal(missingAfterDelete.status, 404);

    assert.equal(deleted.body.contentType, 'text/plain');
    const tombstone = await httpJson(port, 'GET', '/deletedsecrets/versioned?api-version=7.5');
    assert.equal(tombstone.body.contentType, 'text/plain');
    for (const response of [deleted, tombstone]) assert.equal(Object.hasOwn(response.body, 'value'), false);
    const reserved = await httpJson(port, 'PUT', '/secrets/VERSIONED?api-version=7.5', { value: 'replacement' });
    assert.equal(reserved.status, 409);
    assert.equal(reserved.body.error.code, 'Conflict');
    assert.equal((await httpJson(port, 'GET', '/secrets/versioned?api-version=7.5')).status, 404);

    const vault = router.vaults.get('vaultsync');
    router.setSecret({ vaultName: 'vaultsync', secretName: 'versioned', value: crypto.randomUUID() });
    const live = vault.secrets.get('versioned');
    assert.equal((await httpJson(port, 'POST', '/deletedsecrets/VERSIONED/recover?api-version=7.5')).status, 409);
    assert.equal(vault.secrets.get('versioned'), live);
    assert.deepEqual((await httpJson(port, 'GET', '/deletedsecrets/versioned?api-version=7.5')).body, tombstone.body);
    vault.secrets.delete('versioned');

    const recover = await httpJson(port, 'POST', '/deletedsecrets/versioned/recover?api-version=7.5', {});
    assert.equal(recover.status, 200);
    assert.equal(Object.hasOwn(recover.body, 'value'), false);
    assert.equal(recover.body.contentType, 'text/plain');
    const current = await httpJson(port, 'GET', '/secrets/versioned?api-version=7.5');
    assert.equal(current.body.value, 'second');

    const recoveredFirst = await httpJson(port, 'GET', `/secrets/versioned/${firstVersion}?api-version=7.5`);
    assert.equal(recoveredFirst.status, 200);
    assert.equal(recoveredFirst.body.value, 'first');

    const deletedAgain = await httpJson(port, 'DELETE', '/secrets/versioned?api-version=7.5');
    assert.equal(deletedAgain.status, 200);
    const purge = await httpJson(port, 'DELETE', '/deletedsecrets/versioned?api-version=7.5');
    assert.equal(purge.status, 204);
    const reused = await httpJson(port, 'PUT', '/secrets/versioned?api-version=7.5', { value: 'new' });
    assert.equal(reused.status, 200);
    assert.equal((await httpJson(port, 'GET', `/secrets/versioned/${firstVersion}?api-version=7.5`)).status, 404);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('secret metadata updates target one version and never return the value', async t => {
  const changes = [];
  const router = createKeyVaultRouter({ onSecretSet: update => changes.push(update) });
  router.registerVault({ vaultName: 'vaultsync' });
  const server = createKeyVaultRouterServer(router);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const call = (method, path, body) => httpJson(server.address().port, method, path + '?api-version=7.5', body);
  const path = '/secrets/example';
  const first = new URL((await call('PUT', path, { value: 'first', tags: { phase: 'blue' } })).body.id).pathname;
  const last = new URL((await call('PUT', path, { value: 'second' })).body.id).pathname;
  const disabled = await call('PATCH', first, { attributes: { enabled: false } });
  assert.equal(disabled.status, 200);
  assert.equal(Object.hasOwn(disabled.body, 'value'), false);
  assert.equal(disabled.body.tags.phase, 'blue');
  assert.equal((await call('GET', first)).body.error.code, 'Forbidden');
  assert.equal((await call('GET', path)).body.value, 'second');
  assert.equal(changes.length, 2);
  const updated = await call('PATCH', last, { tags: { phase: 'green' }, contentType: 'text/csv' });
  assert.equal(updated.status, 200);
  assert.equal(Object.hasOwn(updated.body, 'value'), false);
  assert.equal(changes.length, 3);
  assert.equal(changes.at(-1).tags.phase, 'green');
  assert.equal((await call('PATCH', last, { value: 'replacement' })).status, 400);
  assert.equal((await call('PATCH', last, { tags: {}, attributes: { enabled: 'no' } })).status, 400);
  assert.equal((await call('GET', path)).body.tags.phase, 'green');
  assert.equal((await call('GET', last)).body.value, 'second');
  assert.equal((await call('GET', path + '/versions')).body.value.length, 2);
  assert.equal((await call('PATCH', first, { attributes: { enabled: true } })).status, 200);
  assert.equal((await call('GET', first)).body.value, 'first');
});

test('secret dates follow the current version through updates and recovery', async t => {
  const changes = [];
  const router = createKeyVaultRouter({ onSecretSet: change => changes.push(change.attributes) });
  router.registerVault({ vaultName: 'vaultsync' });
  const server = createKeyVaultRouterServer(router);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const call = (method, path, body) => httpJson(server.address().port, method, path + '?api-version=7.5', body);
  const path = '/secrets/example', deleted = '/deletedsecrets/example';
  const exp = Date.parse('2030-06-30T23:59:59Z') / 1000;
  assert.equal((await call('PATCH', path, { attributes: { exp } })).status, 404);
  const old = await call('PUT', path, { value: 'old', attributes: { exp: 0 } });
  const first = new URL(old.body.id).pathname;
  const dates = { exp: Date.parse('2029-06-30T23:59:59Z') / 1000, nbf: 0 };
  const set = await call('PUT', path, { value: 'current', attributes: dates });
  assert.deepEqual(changes.at(-1), { enabled: true, ...dates });
  const update = await call('PATCH', path + '/', { attributes: { exp } });
  assert.equal(update.status, 200);
  assert.equal(update.body.id, set.body.id);
  assert.equal(Object.hasOwn(update.body, 'value'), false);
  const current = (await call('GET', path)).body;
  assert.equal(current.attributes.exp, exp);
  assert.equal(current.attributes.nbf, 0);
  for (const [method, body] of [['PUT', { value: 'bad', attributes: { exp: -1 } }],
    ['PATCH', { attributes: { enabled: false, nbf: 1.5 } }]]) {
    const rejected = await call(method, path, body);
    assert.deepEqual([rejected.status, rejected.body.error.code], [400, 'BadParameter']);
    assert.deepEqual((await call('GET', path)).body, current);
  }
  assert.equal(changes.length, 3);
  assert.equal((await call('PATCH', path, { attributes: { enabled: false } })).status, 200);
  assert.equal((await call('GET', '/secrets')).body.value[0].attributes.enabled, false);
  assert.equal((await call('PATCH', first, { attributes: { nbf: 1 } })).status, 200);
  assert.equal((await call('GET', first)).body.attributes.nbf, 1);
  assert.equal((await call('GET', first)).body.value, 'old');
  assert.deepEqual((await call('GET', path + '/versions')).body.value.map(v => v.attributes.exp), [0, exp]);
  await call('DELETE', path);
  const state = createDataPlaneContents({ keyVaultRouter: router });
  const saved = state.export();
  router.vaults.get('vaultsync').deletedSecrets.clear();
  state.import(saved);
  assert.equal((await call('GET', deleted)).body.attributes.exp, exp);
  assert.equal((await call('POST', deleted + '/recover')).body.attributes.nbf, 0);
  assert.deepEqual(changes.at(-1), { enabled: false, exp, nbf: 0 });
});
