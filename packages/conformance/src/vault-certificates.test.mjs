import assert from 'node:assert/strict';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { test } from 'node:test';
import { createKeyVaultRouter, createKeyVaultRouterServer } from '../../azure-data-plane/src/key-vault-router.mjs';

import { createDataPlaneContents } from '../../azure-data-plane/src/data-plane-contents.mjs';

async function fixture(t, routers = {}) {
  const router = createKeyVaultRouter();
  routers.keyVaultRouter = router;
  router.registerVault({ vaultName: 'test-vault' });
  const server = createKeyVaultRouterServer(router);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return (method, path, body, expected = 200) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path: path + '?api-version=7.4', method,
      headers: { host: 'test-vault.vault.azure.net', authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
    }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        if (res.statusCode !== expected) return reject(new Error(method + ' ' + path + ' returned ' + res.statusCode));
        resolve(text ? JSON.parse(text) : null);
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

const policy = { issuer: { name: 'Self' }, secret_props: { contentType: 'application/x-pem-file' },
  x509_props: { subject: 'CN=example.local', sans: { dns_names: ['example.local'] } } };

test('certificate and private material stay linked, fail atomically and recover together', async t => {
  const routers = {};
  const call = await fixture(t, routers);
  const vault = routers.keyVaultRouter.vaults.get('test-vault');
  const path = '/certificates/one';
  await call('POST', path + '/create', { policy: { ...policy, issuer: { name: 'Unsupported' } } }, 501);
  for (const name of ['one', 'two']) await call('POST', '/certificates/' + name + '/create', { policy }, 202);
  const bundle = await call('GET', path);
  const cert = new X509Certificate(Buffer.from(bundle.cer, 'base64'));
  const { value } = await call('GET', new URL(bundle.sid).pathname);
  assert.match(bundle.x5t, /^[A-Za-z0-9_-]{27}$/);
  assert.equal(Buffer.from(bundle.x5t, 'base64url').toString('hex').toUpperCase(), cert.fingerprint.replaceAll(':', ''));
  assert.equal((await call('GET', path + '/versions')).value[0].x5t, bundle.x5t);
  assert.ok(cert.verify(cert.publicKey));
  assert.equal(cert.checkHost('example.local'), 'example.local');
  assert.ok(cert.checkPrivateKey(createPrivateKey(value)));
  assert.equal((await call('GET', new URL(bundle.kid).pathname)).key.kid, bundle.kid);
  assert.equal(JSON.stringify(bundle).includes('PRIVATE KEY'), false);
  const other = await call('GET', '/secrets/two');
  const mixed = createPrivateKey(other.value).export({ type: 'pkcs8', format: 'pem' }) + cert.toString();
  await call('POST', path + '/import', { policy, value: Buffer.from(mixed).toString('base64') }, 400);
  assert.equal((await call('GET', path)).id, bundle.id);
  await call('POST', '/keys/ONE/create', { kty: 'RSA' }, 409);
  assert.equal((await call('GET', '/keys/one')).key.kid, bundle.kid);
  await call('DELETE', '/keys/one', undefined, 409);
  await call('PUT', '/secrets/one', { value: 'overwrite' }, 409);
  await call('DELETE', path);
  for (const object of [path, '/keys/one', '/secrets/one']) await call('GET', object, undefined, 404);
  await call('POST', path + '/create', { policy }, 409);
  vault.certificates.set('one', vault.certificates.get('two'));
  await call('POST', '/deletedcertificates/ONE/recover', undefined, 409);
  assert.equal(vault.certificates.get('one'), vault.certificates.get('two'));
  vault.certificates.delete('one');
  await call('POST', '/deletedcertificates/one/recover');
  assert.ok(cert.checkPrivateKey(createPrivateKey((await call('GET', '/secrets/one')).value)));
  await call('DELETE', path);
  await call('DELETE', '/deletedcertificates/one', undefined, 204);
  await call('GET', '/deletedcertificates/one', undefined, 404);
});

test('active and deleted certificates retain their linked versions after a state round trip', async t => {
  const before = {}, after = {};
  const send = await fixture(t, before);
  for (const name of ['one', 'one', 'two']) await send('POST', '/certificates/' + name + '/create', { policy }, 202);
  const original = await send('GET', '/certificates/one');
  await send('DELETE', '/certificates/two');
  const saved = JSON.parse(JSON.stringify(createDataPlaneContents(before, { onWarning: assert.fail }).export()));
  const read = await fixture(t, after);
  createDataPlaneContents(after, { onWarning: assert.fail }).import(saved);
  assert.deepEqual(await read('GET', '/certificates/one'), original);
  assert.equal((await read('GET', '/certificates/one/versions')).value.length, 2);
  await read('DELETE', '/certificates/one');
  await read('POST', '/deletedcertificates/two/recover');
  const bundle = await read('GET', '/certificates/two');
  const secret = await read('GET', new URL(bundle.sid).pathname);
  assert.ok(new X509Certificate(Buffer.from(bundle.cer, 'base64')).checkPrivateKey(createPrivateKey(secret.value)));
});
