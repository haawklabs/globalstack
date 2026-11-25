import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

const sha = value => createHash('sha256').update(value).digest('hex');
const unfinished = value => ['Pending', 'Running'].includes(value);

// Use ordinary public uploads and a conditional update. Scheduling workloads
// cannot qualify ordering without actual source, runtime, SQL and Search reads.
export async function verifyDocumentInflightOrdering({ request, fixtures, readOlderStarted,
  readNewerCommitted, readOlderFinished, verifyRetainedNewer, deadline,
  uploadKey = randomUUID(), now = Date.now, observe = async () => {} }) {
  assert.ok(Number.isFinite(deadline) && now() < deadline);
  assert.equal(fixtures.length, 2);
  const [older, newer] = fixtures.map(fixture => {
    const bytes = Buffer.from(fixture.base64, 'base64');
    assert.equal(sha(bytes), fixture.sha256);
    assert.equal(fixture.mediaType, 'application/pdf');
    assert.ok(bytes.length > 0 && bytes.length <= 10 * 1024 ** 2);
    return { ...fixture, bytes };
  });
  assert.notEqual(older.sha256, newer.sha256);
  const events = [];
  const retain = async (phase, value) => {
    assert.ok(now() < deadline, 'Ordering probe deadline exhausted');
    const event = { phase, observedAt: new Date(now()).toISOString(), value };
    events.push(event); await observe(event);
    assert.ok(now() < deadline, 'Ordering observation exceeded deadline');
  };
  const call = async (path, options) => {
    assert.ok(now() < deadline);
    const response = await request(path, { ...options, timeoutMs: Math.min(15000, deadline - now()) });
    assert.ok(now() < deadline); return response;
  };
  const uploadStartedAt = now();
  const upload = await call('/documents', { method: 'POST', body: older.bytes,
    headers: { 'content-type': older.mediaType, 'x-document-name': 'ordering.pdf', 'idempotency-key': uploadKey } });
  assert.equal(upload.status, 202); assert.equal(upload.body?.sha256, older.sha256);
  assert.ok(typeof upload.body.documentId === 'string' && upload.body.documentId.length > 0);
  assert.ok(typeof upload.body.etag === 'string' && upload.body.etag.length > 0);
  const source = { documentId: upload.body.documentId, uploadKey, etag: upload.body.etag,
    uploadStartedAt, blobVersion: upload.body.etag.replace(/^"|"$/g, ''), sha256: older.sha256, fileName: 'ordering.pdf', deadline };
  await retain('older-upload', { ...source, deadline: undefined });
  const started = await readOlderStarted(source);
  assert.equal(started.directlyObserved, true); assert.equal(started.sourceReadCompleted, true);
  assert.equal(started.referencedBlobSha256, older.sha256);
  assert.equal(started.documentId, source.documentId); assert.equal(started.blobVersion, source.blobVersion);
  assert.match(started.processingId, /^[a-f0-9]{64}$/);
  assert.equal(started.eventReceiptVerified, true);
  assert.match(started.runtimeLogSha256, /^[a-f0-9]{64}$/);
  assert.equal(unfinished(started.runtimeStatus), true, 'Older work must still be unfinished after reading its bytes');
  await retain('older-read-before-update', started);
  const update = await call(`/documents/${encodeURIComponent(source.documentId)}`, { method: 'PUT', body: newer.bytes,
    headers: { 'content-type': newer.mediaType, 'if-match': source.etag } });
  assert.equal(update.status, 202); assert.equal(update.body?.sha256, newer.sha256);
  assert.equal(update.body.documentId, source.documentId);
  assert.ok(typeof update.body.etag === 'string'); assert.notEqual(update.body.etag, source.etag);
  const expected = { ...source, processingId: started.processingId, newerSha256: newer.sha256,
    newerBlobVersion: update.body.etag.replace(/^"|"$/g, ''), expectedText: newer.expectedText };
  await retain('newer-update', { documentId: source.documentId, blobVersion: expected.newerBlobVersion, sha256: newer.sha256 });
  const committed = await readNewerCommitted(expected);
  assert.equal(committed.directlyObserved, true); assert.equal(committed.sqlSha256, newer.sha256);
  assert.equal(committed.blobVersion, expected.newerBlobVersion);
  assert.equal(committed.documentId, source.documentId);
  assert.match(committed.revisionId, /^[a-f0-9]{64}$/);
  assert.equal(committed.rawSearchRevisionId, committed.revisionId);
  assert.equal(committed.rawSearchDirectlyObserved, true);
  assert.equal(committed.olderInstanceId, started.processingId);
  assert.equal(unfinished(committed.olderRuntimeStatus), true,
    'Newer SQL and raw Search must be visible before the older work finishes');
  await retain('newer-visible-older-unfinished', committed);
  const finished = await readOlderFinished(expected);
  assert.equal(finished.directlyObserved, true); assert.equal(finished.processingId, started.processingId);
  assert.equal(finished.runtimeStatus, 'Completed'); assert.equal(finished.outputState, 'stale');
  assert.equal(finished.scannerContentSha256, older.sha256);
  assert.match(finished.scannerLogSha256, /^[a-f0-9]{64}$/);
  await retain('older-stale-write-guard', finished);
  const retained = await verifyRetainedNewer({ ...expected, newerRevisionId: committed.revisionId });
  assert.equal(retained.directlyObserved, true); assert.equal(retained.sqlSha256, newer.sha256);
  assert.equal(retained.revisionId, committed.revisionId); assert.equal(retained.rawSearchRevisionId, committed.revisionId);
  assert.equal(retained.rawSearchDirectlyObserved, true);
  await retain('newer-retained', retained);
  return { succeeded: true, directlyObserved: true, uploadKey, documentId: source.documentId,
    olderProcessingId: started.processingId, newerRevisionId: committed.revisionId, events,
    scope: 'One observed in-flight older revision reached the stale-write guard after a newer revision became visible in SQL and raw Search. No general scheduling guarantee.' };
}
