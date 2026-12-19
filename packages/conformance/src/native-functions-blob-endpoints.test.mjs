import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { blobHostMasterKeys, createNativeFunctionsPlatform, resolveNativeBlobEndpoints, resolveNativeSearchEndpoints } from '../../azure-data-plane/src/native-functions-platform.mjs';

const subscriptionId = '11111111-1111-4111-8111-111111111111';
const resourceId = `/subscriptions/${subscriptionId}/resourceGroups/fixture/providers/Microsoft.Storage/storageAccounts/pilotdocs`;
const router = { account(name) { return name === 'pilotdocs' ? { resourceId } : null; } };
const valid = { settings: { STORAGE_ENDPOINT: 'https://pilotdocs.blob.core.windows.net/' },
  names: ['STORAGE_ENDPOINT'], router, subscriptionId };

test('native host reads only valid Blob-backed master keys from host secret blobs', () => {
  const key = 'testHostKeyValue1234567890';
  const account = { blobs: new Map([
    ['azure-webjobs-secrets\0app-host/host.json', { body: Buffer.from(JSON.stringify({ masterKey: { value: key, encrypted: false } })) }],
    ['azure-webjobs-secrets\0app-host/functions.json', { body: Buffer.from(JSON.stringify({ masterKey: { value: 'otherHostKeyValue123456789', encrypted: false } })) }],
    ['other-container\0app-host/host.json', { body: Buffer.from(JSON.stringify({ masterKey: { value: 'otherHostKeyValue123456789', encrypted: false } })) }],
    ['azure-webjobs-secrets\0bad-host/host.json', { body: Buffer.from('{') }],
  ]) };
  assert.deepEqual(blobHostMasterKeys(account), [key]);
});

test('native Function platform maps only a deployed Blob account in its subscription', () => {
  assert.deepEqual(resolveNativeBlobEndpoints(valid), [{ setting: 'STORAGE_ENDPOINT', hostname: 'pilotdocs.blob.core.windows.net' }]);
  assert.deepEqual(resolveNativeBlobEndpoints({ ...valid, names: [] }), []);
  assert.deepEqual(resolveNativeBlobEndpoints({ ...valid, settings: {} }), []);
  for (const endpoint of [
    'http://pilotdocs.blob.core.windows.net/', 'https://pilotdocs.blob.core.windows.net:8443/',
    'https://pilotdocs.blob.core.windows.net/other', 'https://pilotdocs.blob.core.windows.net/?sig=private',
    'https://pilotdocs.blob.core.windows.net.evil.example/', 'https://otherdocs.blob.core.windows.net/',
  ]) {
    assert.throws(() => resolveNativeBlobEndpoints({ ...valid, settings: { STORAGE_ENDPOINT: endpoint } }), endpoint);
  }
  assert.throws(() => resolveNativeBlobEndpoints({ ...valid,
    router: { account() { return { resourceId: resourceId.replace(subscriptionId, '22222222-2222-4222-8222-222222222222') }; } } }));
  assert.throws(() => resolveNativeBlobEndpoints({ ...valid, names: ['STORAGE_ENDPOINT', 'STORAGE_ENDPOINT'] }));
});

test('native Function platform maps only a deployed Search service in its subscription', () => {
  const searchId = `/subscriptions/${subscriptionId}/resourceGroups/fixture/providers/Microsoft.Search/searchServices/pilot-search`;
  const settings = { SEARCH_ENDPOINT: 'https://pilot-search.search.windows.net/' };
  const names = ['SEARCH_ENDPOINT'];
  const searchRouter = { services: new Map([['pilot-search', { resourceId: searchId }]]) };
  const store = { resources: new Map([[searchId.toLowerCase(), { type: 'Microsoft.Search/searchServices' }]]) };
  const validSearch = { settings, names, router: searchRouter, store, subscriptionId };
  assert.deepEqual(resolveNativeSearchEndpoints(validSearch), [{ setting: 'SEARCH_ENDPOINT',
    hostname: 'pilot-search.search.windows.net', resourceId: searchId }]);
  assert.deepEqual(resolveNativeSearchEndpoints({ ...validSearch, settings: {} }), []);
  for (const endpoint of ['http://pilot-search.search.windows.net/',
    'https://pilot-search.search.windows.net:8443/', 'https://pilot-search.search.windows.net/other',
    'https://pilot-search.search.windows.net.evil.test/', 'https://unknown.search.windows.net/']) {
    assert.throws(() => resolveNativeSearchEndpoints({ ...validSearch,
      settings: { SEARCH_ENDPOINT: endpoint } }), endpoint);
  }
  assert.throws(() => resolveNativeSearchEndpoints({ ...validSearch,
    router: { services: new Map([['pilot-search', { resourceId: searchId.replace(subscriptionId, '22222222-2222-4222-8222-222222222222') }]]) } }));
  assert.throws(() => resolveNativeSearchEndpoints({ ...validSearch, store: { resources: new Map() } }));
});

test('native platform routes deployed Blob, Search and Key Vault endpoints over verified TLS', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-blob-platform-'));
  const hostAccount = 'pilotworkerhost';
  const appId = `/subscriptions/${subscriptionId}/resourceGroups/fixture/providers/Microsoft.Web/sites/pilot-worker`;
  const resources = new Map([[hostAccount, { resourceId: resourceId.replace('pilotdocs', hostAccount) }],
    ['pilotdocs', { resourceId }]]);
  const searchId = `/subscriptions/${subscriptionId}/resourceGroups/fixture/providers/Microsoft.Search/searchServices/pilot-search`;
  const store = { resources: new Map([[searchId.toLowerCase(), { type: 'Microsoft.Search/searchServices' }]]) };
  const searchRouter = { services: new Map([['pilot-search', { resourceId: searchId }]]),
    handler: () => (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`${req.headers.host} ${req.url}`); } };
  const storageRouter = { account: name => resources.get(name), blobHandler: () => (req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end(req.headers.host);
  }, queueHandler: () => (_req, res) => { res.writeHead(200); res.end(); },
  tableHandler: () => (_req, res) => { res.writeHead(200); res.end(); } };
  const vaultId = `/subscriptions/${subscriptionId}/resourceGroups/fixture/providers/Microsoft.KeyVault/vaults/pilot-vault`;
  store.resources.set(vaultId.toLowerCase(), { type: 'Microsoft.KeyVault/vaults', properties: { enableRbacAuthorization: true } });
  const keyVaultRouter = { workloadAuthorization: async () => null,
    vaults: new Map([['pilot-vault', { vaultName: 'pilot-vault', subscriptionId, resourceGroupName: 'fixture', secrets: new Map() }]]),
    // This test isolates transport forwarding. Signed-token enforcement is
    // exercised separately against the real router in key-vault-token-auth.
    handler: () => (req, res) => { res.writeHead(403); res.end(req.headers.host); } };
  const identityService = { bind: () => ({ identityHeader: 'private-test-header',
    handler: (_req, res) => { res.writeHead(403); res.end(); }, revoke() {} }) };
  // The transport fixture opens listeners on an empty bridge. No container is attached.
  let inspected = false;
  const prepare = createNativeFunctionsPlatform({ checkBridge: async () => { inspected = true; }, identityService, storageRouter: () => storageRouter,
    searchRouter: () => searchRouter, keyVaultRouter: () => keyVaultRouter, store,
    blobEndpoints: ['STORAGE_ENDPOINT'], searchEndpoints: ['SEARCH_ENDPOINT'], dockerWorkloads: true });
  let platform;
  const originalMask = process.umask(0o077);
  try {
    platform = await prepare({ resource: { id: appId, name: 'pilot-worker', properties: {
      siteConfig: { appSettings: [
        { name: 'AzureWebJobsStorage__credential', value: 'managedidentity' },
        { name: 'AzureWebJobsStorage__accountName', value: hostAccount },
        { name: 'STORAGE_ENDPOINT', value: 'https://pilotdocs.blob.core.windows.net/' },
        { name: 'SEARCH_ENDPOINT', value: 'https://pilot-search.search.windows.net/' },
        { name: 'AzureWebJobsSecretStorageType', value: 'keyvault' },
        { name: 'AzureWebJobsSecretStorageKeyVaultUri', value: 'https://pilot-vault.vault.azure.net/' },
      ] },
    } }, signal: new AbortController().signal, directory });
    assert.equal(inspected, true);
    const endpoint = new URL(platform.env.STORAGE_ENDPOINT);
    assert.equal(endpoint.hostname, 'pilotdocs.blob.core.windows.net');
    assert.ok(Number(endpoint.port) > 0);
    const mapping = platform.extraHosts.find(item => item.startsWith(`${endpoint.hostname}:`));
    assert.ok(mapping);
    const gateway = mapping.slice(endpoint.hostname.length + 1);
    if (process.platform !== 'win32') {
      assert.equal((await stat(join(directory, 'platform-ca.pem'))).mode & 0o777, 0o644);
      assert.equal((await stat(join(directory, 'platform-key.pem'))).mode & 0o077, 0);
    }
    const ca = await readFile(join(directory, 'platform-ca.pem'));
    const response = await new Promise((done, fail) => {
      const req = request(endpoint, { ca, lookup: (_name, options, callback) => options.all
        ? callback(null, [{ address: gateway, family: 4 }]) : callback(null, gateway, 4) }, res => {
        let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; });
        res.on('end', () => done({ status: res.statusCode, body: text }));
      });
      req.on('error', fail); req.end();
    });
    assert.equal(response.status, 200);
    assert.equal(response.body, `${endpoint.hostname}:${endpoint.port}`);
    const searchEndpoint = new URL(platform.env.SEARCH_ENDPOINT);
    assert.equal(searchEndpoint.hostname, 'pilot-search.search.windows.net');
    const searchResponse = await new Promise((done, fail) => {
      const req = request(new URL('/indexes?api-version=2025-09-01', searchEndpoint), { ca,
        lookup: (_name, options, callback) => options.all
          ? callback(null, [{ address: gateway, family: 4 }]) : callback(null, gateway, 4) }, res => {
        let body = ''; res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
        res.on('end', () => done({ status: res.statusCode, body }));
      });
      req.on('error', fail); req.end();
    });
    assert.equal(searchResponse.status, 200);
    assert.equal(searchResponse.body, `${searchEndpoint.host} /indexes?api-version=2025-09-01`);
    const vaultEndpoint = new URL(platform.env.AzureWebJobsSecretStorageKeyVaultUri);
    assert.equal(vaultEndpoint.hostname, 'pilot-vault.vault.azure.net');
    assert.ok(platform.extraHosts.includes(`${vaultEndpoint.hostname}:${gateway}`));
    const vaultResponse = await new Promise((done, fail) => {
      const req = request(new URL('/secrets?api-version=7.4', vaultEndpoint), { ca,
        lookup: (_name, options, callback) => options.all
          ? callback(null, [{ address: gateway, family: 4 }]) : callback(null, gateway, 4) }, res => {
        let body = ''; res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
        res.on('end', () => done({ status: res.statusCode, body }));
      });
      req.on('error', fail); req.end();
    });
    assert.equal(vaultResponse.status, 403);
    assert.equal(vaultResponse.body, vaultEndpoint.host);
    assert.deepEqual(platform.readHostMasterKeys(), []);
    keyVaultRouter.vaults.get('pilot-vault').secrets.set('host--masterkey--master', {
      value: 'syntheticHostGeneratedKey12345', attributes: { enabled: true },
    });
    assert.deepEqual(platform.readHostMasterKeys(), ['syntheticHostGeneratedKey12345']);

  } finally {
    process.umask(originalMask);
    await platform?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
