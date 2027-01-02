import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { verifyDocumentApiLifecycle } from './document-api-lifecycle.mjs';

// Success must come from the public API after an actual upload. This probe
// never inserts metadata, fabricates an event, or writes a Search document.
export async function verifyDocumentPublicFlow({ request, uploadKey = randomUUID(), timeoutMs = 90000,
  readCleanEvidence, readRawSearch, readDurableEvidence, readDuplicateEvidence, verifyInference, replayStaleEvent = false, correlateRequests = false, hardDeadline, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  if (correlateRequests) {
    const send = request;
    request = (path, options = {}) => send(path, { ...options,
      headers: { ...options.headers, 'x-correlation-id': uploadKey } });
  }
  if (hardDeadline !== undefined) {
    const remaining = () => {
      const milliseconds = hardDeadline - now();
      assert.ok(milliseconds > 0, 'Public flow deadline exhausted');
      return milliseconds;
    };
    const originalRequest = request;
    request = async (path, options = {}) => {
      const result = await originalRequest(path, { ...options,
        timeoutMs: Math.min(options.timeoutMs ?? 30000, remaining()) });
      remaining(); return result;
    };
    const boundRead = callback => callback && (async probe => {
      remaining();
      const result = await callback({ ...probe, deadline: Math.min(probe.deadline ?? hardDeadline, hardDeadline) });
      remaining(); return result;
    });
    readCleanEvidence = boundRead(readCleanEvidence);
    readRawSearch = boundRead(readRawSearch);
    readDurableEvidence = boundRead(readDurableEvidence);
    readDuplicateEvidence = boundRead(readDuplicateEvidence);
    const originalSleep = sleep;
    sleep = async milliseconds => { await originalSleep(Math.min(milliseconds, remaining())); remaining(); };
    timeoutMs = Math.min(timeoutMs, remaining());
  }
  if (replayStaleEvent) assert.equal(typeof readDuplicateEvidence, 'function', 'Stale replay requires original handler evidence');
  const suffix = createHash('sha256').update(uploadKey).digest('hex').slice(0, 24);
  const originalQuery = `pipelineprobe${suffix}`, fuzzyQuery = `pipelinprobe${suffix}`, updatedQuery = `revisionprobe${suffix}`;
  const bytes = Buffer.from(`${originalQuery} verified document processing and search.`);
  const upload = await request('/documents', { method: 'POST', body: bytes,
    headers: { 'content-type': 'text/plain', 'x-document-name': 'report.txt', 'idempotency-key': uploadKey } });
  assert.equal(upload.status, 202, 'Document upload was not accepted');
  if (correlateRequests) assert.equal(upload.body?.correlationId, uploadKey, 'Upload correlation differs from the requested trace');
  assert.equal(upload.body?.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.ok(typeof upload.body?.documentId === 'string' && upload.body.documentId.length > 0);
  const deadline = now() + timeoutMs;
  let observed, cleanRevision;
  for (;;) {
    const metadata = await request(`/documents/${encodeURIComponent(upload.body.documentId)}`, { method: 'GET' });
    const search = await request(`/search?q=${originalQuery}`, { method: 'GET' });
    assert.equal(metadata.status, 200, 'Document metadata was unavailable');
    assert.equal(search.status, 200, 'Document search was unavailable');
    if (metadata.body?.scan_status === 'CLEAN' && metadata.body?.content_sha256 === upload.body.sha256
      && search.body?.results?.length === 1 && search.body.results[0].documentId === upload.body.documentId) {
      observed = { scanStatus: metadata.body.scan_status, matchingSearchResults: 1 };
      cleanRevision = { revisionId: metadata.body.revision_id, blobVersion: metadata.body.blob_version }; break;
    }
    assert.ok(now() < deadline, 'Upload did not reach matching clean metadata and Search results');
    await sleep(500);
  }
  const fuzzy = await request(`/search?q=${fuzzyQuery}`, { method: 'GET' });
  assert.equal(fuzzy.status, 200, 'Fuzzy document search failed');
  assert.ok(Array.isArray(fuzzy.body?.results) && fuzzy.body.results.length === 1
    && fuzzy.body.results[0].documentId === upload.body.documentId, 'Misspelled query did not find the processed document');
  const cleanEngineEvidence = readCleanEvidence ? await readCleanEvidence({ documentId: upload.body.documentId, sha256: upload.body.sha256, kind: 'clean', ...cleanRevision }) : undefined;
  const durableEvidence = readDurableEvidence ? await readDurableEvidence({ documentId: upload.body.documentId,
    blobVersion: cleanRevision.blobVersion, uploadKey, deadline }) : undefined;
  if (readDurableEvidence) {
    assert.equal(durableEvidence?.directlyObserved, true, 'Durable instance must be directly observed');
    assert.equal(durableEvidence.runtimeStatus, 'Completed', 'Durable instance must be completed');
    assert.equal(durableEvidence.documentId, upload.body.documentId);
    assert.equal(durableEvidence.blobVersion, cleanRevision.blobVersion);
    assert.equal(durableEvidence.processingIdentityMatched, true, 'Durable processing identity must match');
  }
  const duplicateEvidence = readDuplicateEvidence ? await readDuplicateEvidence({ documentId: upload.body.documentId,
    ...cleanRevision, uploadKey, expectedText: bytes.toString('utf8'), deadline }) : undefined;
  if (readDuplicateEvidence) assert.equal(duplicateEvidence?.succeeded, true, 'Duplicate delivery evidence unavailable');
  if (verifyInference) {
    const { snippet } = fuzzy.body.results[0];
    assert.ok(typeof snippet === 'string' && snippet.includes(originalQuery), 'Search text did not match the uploaded document');
    await verifyInference(snippet);
  }
  const lifecycle = await verifyDocumentApiLifecycle({ request, upload, originalBytes: bytes, originalQuery, updatedQuery, readRawSearch,
    readStaleEvidence: replayStaleEvent ? probe => readDuplicateEvidence({ ...probe, uploadKey, eventBlobVersion: cleanRevision.blobVersion }) : undefined,
    timeoutMs, now, sleep });
  return { uploadStatus: upload.status, ...observed,
    ...(correlateRequests ? { trace: { correlationId: uploadKey, documentId: upload.body.documentId,
      sourceSha256: upload.body.sha256, blobVersion: cleanRevision.blobVersion, revisionId: cleanRevision.revisionId } } : {}), fuzzySearchMatched: true, ...(cleanEngineEvidence ? { cleanEngineEvidence } : {}),
    ...(durableEvidence ? { durableEvidence } : {}), ...(duplicateEvidence ? { duplicateEvidence } : {}), lifecycle };
}
