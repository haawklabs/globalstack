import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Drive only the public application API. No direct database writes, fabricated
// events or manual Search updates may satisfy these lifecycle assertions.
export async function verifyDocumentApiLifecycle({ request, upload, originalBytes, fileName = 'report.txt',
  originalQuery = 'pipelineprobe', updatedQuery = 'revisionprobe', readRawSearch, readStaleEvidence, timeoutMs = 60000, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  assert.equal(upload.status, 202);
  if (readStaleEvidence) assert.equal(typeof readRawSearch, 'function', 'Stale-event replay requires direct Search evidence');
  const original = upload.body, path = `/documents/${original.documentId}`;
  const headers = { 'content-type': 'text/plain', 'x-document-name': fileName, 'idempotency-key': original.correlationId };
  const replay = await request('/documents', { method: 'POST', headers, body: originalBytes });
  assert.equal(replay.status, 202, 'Exact upload retry was rejected');
  for (const key of ['documentId', 'sha256', 'etag']) assert.equal(replay.body?.[key], original[key], `Retry changed ${key}`);
  const baseline = await request(`/search?q=${encodeURIComponent(originalQuery)}`, { method: 'GET' });
  assert.equal(baseline.status, 200, 'Original document search failed');
  assert.ok(Array.isArray(baseline.body?.results) && baseline.body.results.some(item => item.documentId === original.documentId),
    'Original query must find this document before its update');
  const rawSearch = {};
  async function observeRaw(probe) {
    const result = await readRawSearch(probe);
    assert.ok(result?.succeeded === true && result?.directlyObserved === true,
      'Raw Search callback did not establish successful direct evidence');
    return result;
  }
  if (readRawSearch) {
    const metadata = await request(path, { method: 'GET' });
    assert.equal(metadata.status, 200);
    rawSearch.baseline = await observeRaw({ stage: 'baseline', documentId: original.documentId,
      revisionId: metadata.body?.revision_id, expectedText: originalBytes.toString('utf8'), deadline: now() + timeoutMs });
  }
  assert.match(updatedQuery, /^[a-z0-9]{1,40}$/i);
  const updatedBytes = Buffer.from(`${updatedQuery} updated document lifecycle content.`);
  const conflict = await request('/documents', { method: 'POST', headers, body: updatedBytes });
  assert.equal(conflict.status, 409, 'Conflicting upload retry was not rejected');
  const staleUpdate = await request(path, { method: 'PUT', headers: { 'content-type': 'text/plain', 'if-match': '"stale-version"' }, body: updatedBytes });
  assert.equal(staleUpdate.status, 412, 'Stale document update was not rejected');
  const update = await request(path, { method: 'PUT', headers: { 'content-type': 'text/plain', 'if-match': original.etag }, body: updatedBytes });
  assert.equal(update.status, 202, 'Valid document update was rejected');
  const expectedHash = createHash('sha256').update(updatedBytes).digest('hex');
  assert.equal(update.body?.sha256, expectedHash);
  assert.notEqual(update.body?.etag, original.etag, 'Update did not create a new version');
  async function awaitState(expectedStatus, expectedCount, contentHash) {
    const deadline = now() + timeoutMs;
    for (;;) {
      const metadata = await request(path, { method: 'GET' });
      const search = await request(`/search?q=${encodeURIComponent(updatedQuery)}`, { method: 'GET' });
      const deleted = expectedStatus === 'DELETED';
      assert.ok((deleted ? [200, 404] : [200]).includes(metadata.status), 'Document metadata request failed');
      assert.equal(search.status, 200, 'Document search request failed');
      let previousSearchCount;
      if (!deleted) {
        const previous = await request(`/search?q=${encodeURIComponent(originalQuery)}`, { method: 'GET' });
        assert.equal(previous.status, 200, 'Previous document content search failed');
        assert.ok(Array.isArray(previous.body?.results));
        previousSearchCount = previous.body.results.length;
      }
      if ((deleted ? metadata.status === 404 : metadata.body?.scan_status === expectedStatus && previousSearchCount === 0)
        && (!contentHash || metadata.body.content_sha256 === contentHash)
        && search.body?.results?.length === expectedCount
        && (expectedCount === 0 || search.body.results[0].documentId === original.documentId)) return { metadataStatus: deleted ? 'ABSENT' : metadata.body.scan_status, metadataHttpStatus: metadata.status,
          searchCount: search.body.results.length, ...(!deleted ? { previousSearchCount } : {}),
          ...(readRawSearch && !deleted ? { revisionId: metadata.body.revision_id } : {}),
          ...(readStaleEvidence && !deleted ? { blobVersion: metadata.body.blob_version } : {}) };
      assert.ok(now() < deadline, `Document lifecycle did not reach ${expectedStatus} with ${expectedCount} search results`);
      await sleep(500);
    }
  }
  const afterUpdate = await awaitState('CLEAN', 1, expectedHash);
  if (readRawSearch) {
    assert.notEqual(afterUpdate.revisionId, rawSearch.baseline.revisionId, 'Raw Search update must bind a new revision');
    rawSearch.afterUpdate = await observeRaw({ stage: 'after-update', documentId: original.documentId,
      revisionId: afterUpdate.revisionId, expectedText: updatedBytes.toString('utf8'),
      obsoleteText: originalQuery, deadline: now() + timeoutMs });
  }
  let staleEvent;
  if (readStaleEvidence) {
    assert.ok(typeof afterUpdate.blobVersion === 'string' && afterUpdate.blobVersion.length > 0);
    staleEvent = await readStaleEvidence({ documentId: original.documentId, revisionId: afterUpdate.revisionId,
      blobVersion: afterUpdate.blobVersion, expectedText: updatedBytes.toString('utf8'), deadline: now() + timeoutMs });
    assert.equal(staleEvent?.succeeded, true); assert.equal(staleEvent.staleEventAfterNewerRevision, true);
  }
  const staleDelete = await request(path, { method: 'DELETE', headers: { 'if-match': original.etag } });
  assert.equal(staleDelete.status, 412, 'Stale document deletion was not rejected');
  const deletion = await request(path, { method: 'DELETE', headers: { 'if-match': update.body.etag } });
  assert.equal(deletion.status, 202, 'Valid document deletion was rejected');
  const afterDelete = await awaitState('DELETED', 0);
  if (readRawSearch) rawSearch.afterDelete = await observeRaw({ stage: 'after-delete',
    documentId: original.documentId, absent: true, deadline: now() + timeoutMs });
  return { replayStatus: replay.status, conflictingReplayStatus: conflict.status, staleUpdateStatus: staleUpdate.status,
    updateStatus: update.status, afterUpdate, staleDeleteStatus: staleDelete.status,
    deleteStatus: deletion.status, afterDelete, ...(staleEvent ? { staleEvent } : {}), ...(readRawSearch ? { rawSearch } : {}) };
}
