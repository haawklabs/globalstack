import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDocumentUploadAuthentication } from './document-upload-auth.mjs';

test('authentication probes retain distinct missing and forged credentials', async () => {
  const requests = [];
  const result = await verifyDocumentUploadAuthentication({ uploadKey: 'same-paired-probe', request: async (path, options) => {
    requests.push({ path, ...options });
    return { status: 401, body: { error: 'invalid_token' } };
  } });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].headers.authorization, undefined);
  assert.equal(requests[1].headers.authorization, 'Bearer a.b.c');
  assert.equal(requests[1].headers['x-ms-client-principal'], 'forged');
  assert.equal(requests[0].headers['idempotency-key'], requests[1].headers['idempotency-key']);
  assert.deepEqual(requests[0].body, requests[1].body);
  assert.equal(result.rejectionVerified, true);
  assert.equal(result.backendAbsenceVerified, false);
  assert.equal(result.rejectionLayerParityVerified, false);
  assert.ok(result.outcomes.every(item => item.applicationInvalidTokenObserved));
});

test('accepted, redirected and forbidden responses cannot pass missing-identity probes', async () => {
  for (const response of [
    { status: 202, body: {} }, { status: 302 },
    { status: 403, body: { error: 'permission_denied' } },
  ]) await assert.rejects(verifyDocumentUploadAuthentication({ request: async () => response }));
});

test('platform rejection without application JSON is retained without claiming application execution', async () => {
  const result = await verifyDocumentUploadAuthentication({ request: async () => ({ status: 401 }) });
  assert.ok(result.outcomes.every(item => !item.applicationInvalidTokenObserved));
  assert.equal(result.rejectionLayerParityVerified, false);
  assert.equal(result.backendAbsenceVerified, false);
});

test('a correctly denied first probe cannot hide an accepted forged identity', async () => {
  let calls = 0;
  await assert.rejects(verifyDocumentUploadAuthentication({ request: async () => ++calls === 1
    ? { status: 401, body: { error: 'invalid_token' } } : { status: 202 } }), /forged-identity/);
  assert.equal(calls, 2);
});

test('denied uploads require empty complete inventories before and after each request', async () => {
  const calls = [];
  const result = await verifyDocumentUploadAuthentication({
    request: async () => { calls.push('POST'); return { status: 401 }; },
    readLandingInventory: async () => { calls.push('list'); return { complete: true, blobCount: 0, pages: 1 }; },
  });
  assert.deepEqual(calls, ['list', 'POST', 'list', 'POST', 'list']);
  assert.equal(result.backendAbsenceVerified, true);
  assert.equal(result.rejectionLayerParityVerified, false);
  assert.equal(result.inventories.length, 3);
});

test('unexpected blobs or incomplete enumeration fail despite HTTP 401', async () => {
  for (const bad of [{ complete: true, blobCount: 1, pages: 2 }, { complete: false, blobCount: 0, pages: 1 }]) {
    let lists = 0, posts = 0;
    await assert.rejects(verifyDocumentUploadAuthentication({
      request: async () => { posts++; return { status: 401 }; },
      readLandingInventory: async () => ++lists === 1 ? { complete: true, blobCount: 0, pages: 1 } : bad,
    }));
    assert.equal(posts, 1);
  }
});

test('nonempty baseline fails before issuing any unauthorized POST', async () => {
  let posts = 0;
  await assert.rejects(verifyDocumentUploadAuthentication({
    request: async () => { posts++; return { status: 401 }; },
    readLandingInventory: async () => ({ complete: true, blobCount: 1, pages: 1 }),
  }), /empty landing/);
  assert.equal(posts, 0);
});
