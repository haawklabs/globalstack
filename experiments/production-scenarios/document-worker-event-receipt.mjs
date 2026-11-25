import assert from 'node:assert/strict';
import { documentEvent } from './document-app/events.mjs';
import { documentIdentity } from './document-app/repository.mjs';
import { eventSourceHash, eventReceiptHash } from './document-app/event-receipt-identity.mjs';

export async function readDocumentWorkerEventReceipt({ source, storageEndpoint, storageResourceId,
  tenantId, request, deadline, requirePublishedTime = false, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  assert.ok(Number.isFinite(deadline));
  const blobUrl = new URL(source.blobUrl);
  const blobName = blobUrl.pathname.split('/').slice(2).map(decodeURIComponent).join('/');
  const etag = source.etag.replace(/^"|"$/g, '');
  const sourceSha256 = eventSourceHash({ blobName, etag });
  for (;;) {
    const remaining = deadline - now(); assert.ok(remaining > 0, 'Worker event receipt deadline exhausted');
    const response = await request(`/event-diagnostics/receipts/${sourceSha256}.json`, {
      method: 'GET', maxResponseBytes: 65536, timeoutMs: Math.min(15000, remaining) });
    assert.ok(now() < deadline, 'Worker event receipt response exceeded deadline');
    if (response.status === 404) { await sleep(Math.min(1000, deadline - now())); continue; }
    assert.equal(response.status, 200);
    const receipt = response.body; assert.equal(receipt?.schemaVersion, 1);
    assert.equal(receipt.eventSha256, eventReceiptHash(receipt.event));
    const parsed = documentEvent(receipt.event, { storageEndpoint, storageResourceId, landingContainer: 'landing' });
    assert.ok(parsed && !parsed.deleted); assert.equal(parsed.tenant, tenantId);
    assert.equal(parsed.blobUrl, blobUrl.href); assert.equal(parsed.blobName, blobName); assert.equal(parsed.etag, etag);
    assert.equal(documentIdentity(tenantId, parsed.blobUrl), source.documentId);
    assert.match(receipt.invocationId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
    const receivedAt = Date.parse(receipt.receivedAt);
    assert.ok(Number.isFinite(source.uploadStartedAt) && Number.isFinite(receivedAt)
      && receivedAt >= source.uploadStartedAt - 5000 && receivedAt <= now() + 5000);
    // Latency must start at the original BlobCreated event, not the later
    // handler receipt. Missing provider time cannot establish that interval.
    const publishedAt = Date.parse(receipt.event.eventTime);
    if (requirePublishedTime || receipt.event.eventTime !== undefined) {
      assert.ok(typeof receipt.event.eventTime === 'string' && Number.isFinite(publishedAt)
        && publishedAt >= source.uploadStartedAt - 5000 && publishedAt <= receivedAt + 5000,
      'Original BlobCreated publication time is missing or outside the source observation window');
    }
    return { directlyObserved: true, documentId: source.documentId, blobVersion: etag,
      processingId: parsed.correlationId, sourceSha256, eventSha256: receipt.eventSha256, invocationId: receipt.invocationId, receivedAt: receipt.receivedAt,
      ...(Number.isFinite(publishedAt) ? { eventPublishedAt: receipt.event.eventTime } : {}) };
  }
}
