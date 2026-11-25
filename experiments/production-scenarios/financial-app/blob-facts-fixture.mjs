import { readSeedUploadFiles } from './seed-upload-files.mjs';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { readFile } from 'node:fs/promises';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { createEmulatorRuntime } from '../../../packages/azure-data-plane/src/emulator-runtime.mjs';
import { ResourceStore } from '../../../packages/core/src/resource-store.mjs';
import { createArmServer } from '../../../packages/azure-control-plane/src/server.mjs';
import { loadBlobSeedFacts } from './blob-seed-facts.mjs';

const subscription = '00000000-0000-0000-0000-000000000000';
const tenant = '11111111-1111-4111-8111-111111111111', principal = '22222222-2222-4222-8222-222222222222';
const issuer = 'https://identity.globalstack.test/financial';
const account = 'financialseed', container = 'filings';
const group = `/subscriptions/${subscription}/resourceGroups/financial-seed`;
const accountId = `${group}/providers/Microsoft.Storage/storageAccounts/${account}`;

export async function createSeedBlobFactsFixture(t) {
  const pair = await generateKeyPair('RS256', { extractable: true });
  const key = { ...await exportJWK(pair.publicKey), kid: 'financial-test', alg: 'RS256', use: 'sig' };
  const store = new ResourceStore();
  const runtime = createEmulatorRuntime({ store, storageTokenTrusts: [{ issuer, tenantId: tenant,
    subscriptionIds: [subscription], jwks: { keys: [key] } }] });
  t.after(() => runtime.dispose());
  const listen = async server => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    return `http://127.0.0.1:${server.address().port}/`;
  };
  const origin = await listen(createServer(runtime.storageRouter.blobHandler()));
  const arm = await listen(createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource }));
  const management = async (method, path, body) => {
    const response = await fetch(new URL(path, arm), { method, headers: { authorization: 'Bearer globalstack-local-token',
      'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.ok(response.status >= 200 && response.status < 300);
    await response.text();
  };
  await management('PUT', `${group}?api-version=2025-04-01`, { location: 'westus2' });
  await management('PUT', `${accountId}?api-version=2023-05-01`, { location: 'westus2', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties: {} });
  for (let i = 0; i < 6; i++) await management('GET', `${accountId}?api-version=2023-05-01`);
  const containerId = `${accountId}/blobServices/default/containers/${container}`;
  await management('PUT', `${containerId}?api-version=2023-05-01`, { properties: {} });
  const role = `${containerId}/providers/Microsoft.Authorization/roleAssignments/33333333-3333-4333-8333-333333333333`;
  await management('PUT', `${role}?api-version=2022-04-01`, { properties: { principalId: principal,
    roleDefinitionId: `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/ba92f5b4-2d11-453d-a403-e96b0029c9fe` } });
  const now = Math.floor(Date.now() / 1000);
  const signed = await new SignJWT({ iss: issuer, tid: tenant, oid: principal, aud: 'https://storage.azure.com/',
    iat: now, nbf: now - 1, exp: now + 300 }).setProtectedHeader({ alg: 'RS256', kid: key.kid }).sign(pair.privateKey);
  const send = (method, file, body = Buffer.alloc(0), corpusTenant = 'tenant-alpha') => new Promise((resolve, reject) => {
    const req = request(new URL(`/${container}/${corpusTenant}/${file}`, origin), { method, headers: {
      host: `${account}.blob.core.windows.net`, authorization: `Bearer ${signed}`, 'x-ms-version': '2023-11-03',
      'x-ms-blob-type': 'BlockBlob', 'content-length': body.length } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.end(body);
  });
  const corpus = new URL('./corpus/', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('manifest.json', corpus)));
  const seedUploads = await readSeedUploadFiles({ manifest, corpus, authorizedTenant: 'tenant-alpha' });
  for (const entry of seedUploads) assert.equal(await send('PUT', entry.file, entry.bytes), 201);
  const options = { manifest, account, container, origin, authorizedTenant: 'tenant-alpha',
    credential: { getToken: async () => ({ token: signed }) } };
  const facts = await loadBlobSeedFacts(options);
  return facts;
}
