import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DefaultAzureCredential } from '@azure/identity';

// Admin-only qualification of generated pilot secrets. The caller supplies a
// known synthetic value's hash; neither secret values nor tokens are returned.
export function createKeyVaultDiagnostic({ env = process.env, credential, fetchImpl = fetch } = {}) {
  const endpoint = new URL(env.KEY_VAULT_ENDPOINT);
  assert.ok(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password
    && !endpoint.search && !endpoint.hash && endpoint.pathname === '/');
  assert.match(endpoint.hostname, /^[a-z][a-z0-9-]{1,22}[a-z0-9]\.vault\.azure\.net$/);
  assert.match(env.AZURE_CLIENT_ID ?? '', /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  const names = { authorized: env.DOCUMENT_KEY_VAULT_ALLOWED_SECRET, denied: env.DOCUMENT_KEY_VAULT_DENIED_SECRET };
  for (const name of Object.values(names)) assert.match(name ?? '', /^[a-zA-Z0-9-]{1,127}$/);
  assert.notEqual(names.authorized.toLowerCase(), names.denied.toLowerCase());
  const identity = credential ?? new DefaultAzureCredential({ managedIdentityClientId: env.AZURE_CLIENT_ID });
  return async request => {
    const probe = request.params?.probe, expectedHash = request.headers.get('x-expected-secret-sha256');
    if (!Object.hasOwn(names, probe ?? '') || !/^[a-f0-9]{64}$/.test(expectedHash ?? '')) {
      return { status: 400, jsonBody: { error: 'InvalidDiagnosticInput' } };
    }
    try {
      const signal = AbortSignal.timeout(10000);
      const token = await identity.getToken('https://vault.azure.net/.default', { abortSignal: signal });
      const url = new URL(`/secrets/${encodeURIComponent(names[probe])}?api-version=7.4`, endpoint);
      const response = await fetchImpl(url, { method: 'GET', redirect: 'error', signal,
        headers: { authorization: `Bearer ${token.token}` } });
      if (response.status !== 200) {
        await response.body?.cancel();
        return { status: response.status, jsonBody: { probe, upstreamStatus: response.status } };
      }
      const chunks = []; let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.length; assert.ok(size <= 65536); chunks.push(chunk);
      }
      const secret = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(typeof secret.value, 'string');
      assert.ok(secret.attributes?.enabled !== false);
      return { status: 200, jsonBody: { probe, upstreamStatus: 200,
        matchesExpected: createHash('sha256').update(secret.value).digest('hex') === expectedHash } };
    } catch { return { status: 502, jsonBody: { probe, error: 'KeyVaultDiagnosticFailed' } }; }
  };
}
