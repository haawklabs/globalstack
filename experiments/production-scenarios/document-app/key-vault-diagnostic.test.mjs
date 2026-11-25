import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createKeyVaultDiagnostic } from './key-vault-diagnostic.mjs';
const env = { KEY_VAULT_ENDPOINT: 'https://pilot-secrets.vault.azure.net/',
  AZURE_CLIENT_ID: '22222222-2222-4222-8222-222222222222',
  DOCUMENT_KEY_VAULT_ALLOWED_SECRET: 'allowed', DOCUMENT_KEY_VAULT_DENIED_SECRET: 'denied' };
const value = 'generated-pilot-marker-not-a-production-credential';
const hash = createHash('sha256').update(value).digest('hex');
const input = (probe = 'authorized', digest = hash) => ({ params: { probe }, headers: new Headers({ 'x-expected-secret-sha256': digest }) });
const credential = { async getToken(scope, options) {
  assert.equal(scope, 'https://vault.azure.net/.default'); assert.ok(options.abortSignal);
  return { token: 'synthetic-workload-token' };
} };

test('secret diagnostic uses the assigned credential and returns only a comparison', async () => {
  const handler = createKeyVaultDiagnostic({ env, credential, fetchImpl: async (url, options) => {
    assert.equal(url.href, 'https://pilot-secrets.vault.azure.net/secrets/allowed?api-version=7.4');
    assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, 'Bearer synthetic-workload-token');
    return new Response(JSON.stringify({ value, attributes: { enabled: true } }));
  } });
  const result = await handler(input());
  assert.deepEqual(result, { status: 200, jsonBody: { probe: 'authorized', upstreamStatus: 200, matchesExpected: true } });
  assert.equal((await handler(input('authorized', 'a'.repeat(64)))).jsonBody.matchesExpected, false);
  assert.ok(!JSON.stringify(result).includes(value)); assert.ok(!JSON.stringify(result).includes('synthetic-workload-token'));
});

test('denied and missing secrets retain their HTTP outcome without returning upstream content', async () => {
  for (const status of [401, 403, 404, 429]) {
    const handler = createKeyVaultDiagnostic({ env, credential, fetchImpl: async url => {
      assert.equal(url.pathname, '/secrets/denied'); return new Response(value, { status });
    } });
    const result = await handler(input('denied'));
    assert.deepEqual(result, { status, jsonBody: { probe: 'denied', upstreamStatus: status } });
  }
});

test('probe selection cannot change the endpoint or request an arbitrary secret', async () => {
  let calls = 0;
  const handler = createKeyVaultDiagnostic({ env, credential, fetchImpl: async () => { calls++; throw Error(value); } });
  assert.equal((await handler(input('https://elsewhere.invalid'))).status, 400);
  assert.equal((await handler(input('__proto__'))).status, 400);
  assert.equal((await handler(input('authorized', 'invalid'))).status, 400);
  assert.equal(calls, 0);
  const result = await handler(input()); assert.equal(result.status, 502);
  assert.ok(!JSON.stringify(result).includes(value));
  for (const KEY_VAULT_ENDPOINT of ['http://pilot-secrets.vault.azure.net', 'https://elsewhere.invalid', 'https://pilot-secrets.vault.azure.net/other', 'https://user:pass@pilot-secrets.vault.azure.net']) {
    assert.throws(() => createKeyVaultDiagnostic({ env: { ...env, KEY_VAULT_ENDPOINT } }));
  }
});

test('malformed, disabled and oversized successful responses cannot establish a secret match', async () => {
  for (const body of ['not-json', JSON.stringify({ value, attributes: { enabled: false } }), JSON.stringify({ value: 'x'.repeat(65537) })]) {
    const handler = createKeyVaultDiagnostic({ env, credential, fetchImpl: async () => new Response(body) });
    assert.equal((await handler(input())).status, 502);
  }
});
