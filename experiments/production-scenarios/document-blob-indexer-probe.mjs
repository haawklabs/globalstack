import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { projectionIndex, projectionIndexer } from './document-app/search-projection.mjs';

// A new destination excludes the application's push-indexing path. Its source
// must be a projection emitted by the real worker for an observed public upload.
export async function verifyDocumentBlobIndexer({ source, runId, readProjection, readWorkerConfiguration,
  searchRequest, deadline, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)), observe = () => {} }) {
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  assert.match(runId, /^[a-f0-9]{12}$/);
  assert.match(source.documentId, uuid); assert.match(source.uploadKey, uuid);
  assert.match(source.revisionId, /^[a-f0-9]{64}$/);
  assert.ok(typeof source.expectedText === 'string' && source.expectedText.length > 0);
  assert.ok(Number.isFinite(deadline));
  const remaining = () => { const ms = deadline - now(); assert.ok(ms > 0, 'Blob indexer probe deadline exhausted'); return ms; };
  const request = async (path, options = {}) => {
    const result = await searchRequest(path, { ...options, timeoutMs: Math.min(15000, remaining()) });
    remaining(); observe({ phase: 'indexer-http', path, method: options.method ?? 'GET', ...result }); return result;
  };
  remaining(); const worker = await readWorkerConfiguration({ deadline }); remaining();
  assert.equal(worker.status, 200); assert.equal(worker.body?.searchIndex, 'documents');
  const projection = await readProjection({ documentId: source.documentId, deadline }); remaining();
  assert.equal(projection.status, 200);
  const body = projection.body;
  assert.equal(body.document_id, source.documentId); assert.equal(body.revision_id, source.revisionId);
  assert.equal(body.root_correlation_id, source.uploadKey); assert.equal(body.extracted_text.trim(), source.expectedText.trim());
  assert.equal(body.deleted, 'false'); assert.equal(body.scan_status, 'CLEAN');
  assert.match(projection.bodySha256, /^[a-f0-9]{64}$/);
  const indexName = `projection-proof-${runId}`, indexerName = `projection-proof-indexer-${runId}`;
  assert.equal((await request(`/indexes('${indexName}')?api-version=2025-09-01`)).status, 404);
  assert.equal((await request(`/indexers('${indexerName}')?api-version=2025-09-01`)).status, 404);
  const index = { ...structuredClone(projectionIndex), name: indexName };
  const created = await request(`/indexes('${indexName}')?api-version=2025-09-01`, { method: 'PUT', body: index });
  assert.ok([200, 201].includes(created.status));
  const indexer = { ...structuredClone(projectionIndexer), name: indexerName, targetIndexName: indexName };
  const createdAt = now();
  const configured = await request(`/indexers('${indexerName}')?api-version=2025-09-01`, { method: 'PUT', body: indexer });
  assert.ok([200, 201].includes(configured.status));
  const started = await request(`/indexers('${indexerName}')/search.run?api-version=2025-09-01`, { method: 'POST' });
  // Creation may already have started Azure's initial indexer execution.
  // An explicit conflict is observed; ambiguous submissions are never retried.
  assert.ok([202, 409].includes(started.status));
  let execution;
  for (;;) {
    const status = await request(`/indexers('${indexerName}')/search.status?api-version=2025-09-01`);
    assert.equal(status.status, 200); assert.equal(status.body?.name, indexerName);
    const candidate = status.body.lastResult;
    if (candidate?.status === 'success' && Number.isSafeInteger(candidate.itemsProcessed) && candidate.itemsProcessed > 0) {
      assert.equal(candidate.itemsFailed, 0); assert.ok(Array.isArray(candidate.errors) && candidate.errors.length === 0);
      const start = Date.parse(candidate.startTime), end = Date.parse(candidate.endTime);
      assert.ok(Number.isFinite(start) && Number.isFinite(end) && start >= createdAt - 5000
        && end >= start && end <= now() + 5000, 'Indexer execution does not match this fresh indexer');
      execution = candidate; break;
    }
    assert.ok(!['persistentFailure', 'transientFailure'].includes(candidate?.status), 'Indexer execution failed');
    await sleep(Math.min(1000, remaining()));
  }
  let found;
  for (;;) {
    const queried = await request(`/indexes('${indexName}')/docs/search?api-version=2025-09-01`, {
      method: 'POST', body: { search: '*', filter: `document_id eq '${source.documentId}'`, top: 2,
        select: 'document_id,revision_id,extracted_text' } });
    assert.equal(queried.status, 200); assert.ok(Array.isArray(queried.body?.value));
    assert.ok(queried.body.value.length <= 1, 'Indexer destination returned duplicate source documents');
    if (queried.body.value.length === 1) {
      found = queried.body.value[0];
      assert.equal(found.document_id, source.documentId); assert.equal(found.revision_id, source.revisionId);
      assert.equal(found.extracted_text.trim(), source.expectedText.trim()); break;
    }
    await sleep(Math.min(1000, remaining()));
  }
  return { succeeded: true, directlyObserved: true, indexName, indexerName, configuredPushIndex: worker.body.searchIndex,
    sourceDocumentId: source.documentId, sourceRevisionId: source.revisionId, sourceUploadId: source.uploadKey,
    projectionBodySha256: projection.bodySha256, textSha256: createHash('sha256').update(found.extracted_text).digest('hex'),
    startStatus: started.status, execution,
    scope: 'Worker-created clean projection traverses the Blob indexer into a fresh index distinct from application push indexing' };
}
