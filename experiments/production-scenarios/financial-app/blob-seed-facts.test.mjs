import { readSeedUploadFiles } from './seed-upload-files.mjs';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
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

test('authenticated Blob bytes feed cited calculations and reject missing, changed and denied sources', async t => {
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
  const observations = [];
  const options = { manifest, account, container, origin, authorizedTenant: 'tenant-alpha',
    credential: { getToken: async () => ({ token: signed }) }, observe: event => observations.push(event) };
  const facts = await loadBlobSeedFacts(options);
  const result = facts.calculate({ operation: 'percentageChange', selectors: [
    { company: 'alpha', period: 'FY2025 H2', metric: 'revenue' }, { company: 'alpha', period: 'FY2024 H2', metric: 'revenue' }] });
  assert.equal(result.value, '14.285714');
  assert.deepEqual(result.citations.map(item => item.documentId), ['alpha-2025-h2-r2', 'alpha-2024-h2-r1']);
  // The operator authorizes each corpus independently. These are fixed queries,
  // not an assertion that a model understood the natural-language questions.
  let numericAnswers = 0;
  for (const company of ['alpha', 'beta']) {
    if (company === 'beta') {
      const betaUploads = await readSeedUploadFiles({ manifest, corpus, authorizedTenant: 'tenant-beta' });
      for (const entry of betaUploads) assert.equal(await send('PUT', entry.file, entry.bytes, 'tenant-beta'), 201);
    }
    const selected = company === 'alpha' ? facts : await loadBlobSeedFacts({ ...options, authorizedTenant: 'tenant-beta', observe: () => {} });
    for (const question of manifest.questions.filter(q => q.expected.outcome === 'answer' && q.id.includes(`-${company}-`))) {
      const match = /^(revenue|margin|growth)-(alpha|beta)-(20\d\d)-(h[12])$/.exec(question.id);
      assert.ok(match);
      const [, kind, , year, half] = match;
      const selector = { company, period: `FY${year} ${half.toUpperCase()}`, metric: 'revenue' };
      const answer = kind === 'revenue' ? selected.fact(selector)
        : selected.calculate({ operation: kind === 'margin' ? 'percentageOf' : 'percentageChange', selectors: kind === 'margin'
          ? [{ ...selector, metric: 'operatingIncome' }, selector]
          : [selector, { ...selector, period: `FY${Number(year) - 1} H2` }] });
      assert.equal(answer.value, question.expected.value, question.id);
      assert.deepEqual(kind === 'revenue' ? [answer.citation] : answer.citations, question.expected.citations);
      numericAnswers++;
    }
    assert.equal(selected.fact({ company, period: 'FY2026 H2', metric: 'freeCashFlow' }), null);
  }
  assert.equal(numericAnswers, 22);
  assert.equal(facts.fact({ tenant: 'tenant-beta', company: 'beta', period: 'FY2025 H2', metric: 'revenue' }), null);
  assert.equal(facts.fact({ tenant: 'tenant-beta', company: 'alpha', period: 'FY2025 H2', metric: 'revenue' }).value, '120');
  assert.equal(observations.length, 7); assert.ok(observations.every(item => item.status === 200));
  const target = 'alpha-2025-h2-r2.txt', original = await readFile(new URL(target, corpus));
  assert.equal(await send('PUT', target, Buffer.concat([original, Buffer.from('\n')])), 201);
  await assert.rejects(loadBlobSeedFacts(options), /hash mismatch/);
  assert.equal(await send('DELETE', target), 202);
  await assert.rejects(loadBlobSeedFacts(options), /HTTP 404/);
  await management('DELETE', `${role}?api-version=2022-04-01`);
  await assert.rejects(loadBlobSeedFacts(options), /HTTP 403/);
});

async function transportFixture(t, handler, count = 1) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { account, container, origin: `http://127.0.0.1:${server.address().port}/`, authorizedTenant: 'tenant-alpha',
    credential: { getToken: async () => ({ token: 'synthetic-transport-test' }) },
    manifest: { schemaVersion: 1, documents: Array.from({ length: count }, (_, i) => ({
      id: `alpha-${i}`, file: `alpha-${i}.txt`, tenant: 'tenant-alpha', sha256: '0'.repeat(64) })) } };
}

test('expired deadlines do not request credentials and stalled credentials are bounded', async () => {
  const manifest = JSON.parse(await readFile(new URL('./corpus/manifest.json', import.meta.url)));
  const options = { manifest, account, container, origin: `https://${account}.blob.core.windows.net/`, authorizedTenant: 'tenant-alpha' };
  let called = false;
  await assert.rejects(loadBlobSeedFacts({ ...options, deadline: 0,
    credential: { getToken() { called = true; } } }), /deadline exceeded/);
  assert.equal(called, false);
  await assert.rejects(loadBlobSeedFacts({ ...options, deadline: Date.now() + 20,
    credential: { getToken: () => new Promise(() => {}) } }), /credential deadline exceeded/);
});
test('redirects are rejected without contacting their destination', async t => {
  let destinationCalls = 0;
  const destination = await transportFixture(t, (_, res) => { destinationCalls++; res.end('unexpected'); });
  const options = await transportFixture(t, (_, res) => { res.writeHead(302, { location: destination.origin }); res.end(); });
  await assert.rejects(loadBlobSeedFacts(options), /HTTP 302/);
  assert.equal(destinationCalls, 0);
});
test('download limits bound individual files and the whole corpus', async t => {
  const single = await transportFixture(t, (_, res) => res.end(Buffer.alloc(65537)));
  await assert.rejects(loadBlobSeedFacts(single), /byte limit/);
  const aggregate = await transportFixture(t, (_, res) => res.end(Buffer.alloc(65536)), 17);
  await assert.rejects(loadBlobSeedFacts(aggregate), /byte limit/);
});
test('truncated and stalled reads cannot supply verified facts', async t => {
  const truncated = await transportFixture(t, (_, res) => { res.writeHead(200, { 'content-length': 100 }); res.write('short'); setImmediate(() => res.destroy()); });
  await assert.rejects(loadBlobSeedFacts(truncated));
  const stalled = await transportFixture(t, () => {});
  await assert.rejects(loadBlobSeedFacts({ ...stalled, deadline: Date.now() + 30 }));
});
