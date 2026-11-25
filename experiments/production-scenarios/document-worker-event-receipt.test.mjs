import assert from 'node:assert/strict';
import test from 'node:test';
import { readDocumentWorkerEventReceipt } from './document-worker-event-receipt.mjs';
import { documentIdentity } from './document-app/repository.mjs';
import { eventReceiptHash } from './document-app/event-receipt-identity.mjs';
function fixture() {
  const tenantId = 'tenant', storageEndpoint = 'https://owned.blob.core.windows.net/';
  const storageResourceId = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/owned/providers/Microsoft.Storage/storageAccounts/owned';
  const blobUrl = `${storageEndpoint}landing/${tenantId}/principal/upload/source.txt`;
  const event = { id: 'original-event', topic: storageResourceId, eventType: 'Microsoft.Storage.BlobCreated',
    subject: `/blobServices/default/containers/landing/blobs/${tenantId}/principal/upload/source.txt`,
    data: { url: blobUrl, sequencer: '0123', eTag: 'etag123' } };
  const receipt = { schemaVersion: 1, eventSha256: eventReceiptHash(event), event,
    receivedAt: new Date(100000).toISOString(), invocationId: '11111111-1111-4111-8111-111111111111' };
  const calls = [];
  const options = { tenantId, storageEndpoint, storageResourceId, deadline: 110000, now: () => 100000,
    source: { blobUrl, etag: '"etag123"', documentId: documentIdentity(tenantId, blobUrl), uploadStartedAt: 99999 },
    request: async (path, options) => { calls.push({ path, ...options }); return { status: 200, body: receipt }; } };
  return { options, receipt, calls };
}
test('the original handler receipt binds the live source and performs no replay or writes', async () => {
  const f = fixture(), result = await readDocumentWorkerEventReceipt(f.options);
  assert.equal(result.directlyObserved, true); assert.equal(result.documentId, f.options.source.documentId);
  assert.ok(f.calls.every(call => call.method === 'GET')); assert.equal(f.calls.length, 1);
});
test('changed envelopes, unrelated sources and stale timestamps cannot establish delivery', async () => {
  for (const change of [f => { f.receipt.event.data.url += '.other'; },
    f => { f.options.source.documentId = '22222222-2222-4222-8222-222222222222'; },
    f => { f.receipt.receivedAt = new Date(0).toISOString(); }]) {
    const f = fixture(); change(f); await assert.rejects(readDocumentWorkerEventReceipt(f.options));
  }
});

test('latency receipt requires the original source-bound BlobCreated timestamp', async () => {
  const missing = fixture();
  await assert.rejects(readDocumentWorkerEventReceipt({ ...missing.options, requirePublishedTime: true }), /publication time/);
  for (const value of ['invalid', new Date(0).toISOString(), new Date(200000).toISOString()]) {
    const f = fixture(); f.receipt.event.eventTime = value;
    f.receipt.eventSha256 = eventReceiptHash(f.receipt.event);
    await assert.rejects(readDocumentWorkerEventReceipt({ ...f.options, requirePublishedTime: true }), /publication time/);
  }
  const f = fixture();
  f.receipt.event.eventTime = new Date(99999).toISOString();
  f.receipt.eventSha256 = eventReceiptHash(f.receipt.event);
  const result = await readDocumentWorkerEventReceipt({ ...f.options, requirePublishedTime: true });
  assert.equal(result.eventPublishedAt, f.receipt.event.eventTime);
  assert.notEqual(result.eventPublishedAt, result.receivedAt);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});
