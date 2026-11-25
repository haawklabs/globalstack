import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Concurrency here means overlapping public submissions. Worker processing
// overlap needs separate runtime evidence and is not inferred from completion.
export async function verifyDocumentConcurrentFlow({ request, uploadKeys, batchKey, tenantId,
  readCleanEvidence, readLogicalState, readRawSearch, deadline, now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  assert.equal(uploadKeys.length, 5);
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  assert.ok(uploadKeys.every(key => uuid.test(key)) && new Set(uploadKeys).size === 5);
  assert.match(batchKey, uuid);
  const suffix = batchKey.replaceAll('-', '').slice(0, 20);
  const marker = `batch${suffix}`;
  const words = ['albatross', 'cinnamon', 'dandelion', 'evergreen', 'fireplace'];
  const remaining = () => { const value = deadline - now(); assert.ok(value > 0, 'Concurrent batch deadline exhausted'); return value; };
  let active = 0, maximumActiveSubmissions = 0;
  const uploads = await Promise.all(uploadKeys.map(async (uploadKey, index) => {
    const queryTerm = `${words[index]}${suffix}`;
    const bytes = Buffer.from(`${marker} ${queryTerm} verified concurrent document ${index}.`);
    const expectedSha256 = createHash('sha256').update(bytes).digest('hex');
    const startedAt = now(); let attempted = false, status;
    try {
      const timeoutMs = Math.min(30000, remaining());
      attempted = true; active++; maximumActiveSubmissions = Math.max(maximumActiveSubmissions, active);
      const response = await request('/documents', { method: 'POST', body: bytes, timeoutMs,
        headers: { 'content-type': 'text/plain', 'x-document-name': `concurrent-${index}.txt`, 'idempotency-key': uploadKey } });
      status = response.status;
      assert.ok(now() < deadline);
      assert.equal(response.status, 202); assert.equal(response.body?.sha256, expectedSha256);
      assert.match(response.body?.documentId ?? '', uuid);
      assert.ok(typeof response.body.etag === 'string' && response.body.etag.length > 0);
      return { index, uploadKey, queryTerm, expectedSha256, expectedText: bytes.toString(),
        startedAt, finishedAt: now(), accepted: true, status: response.status, documentId: response.body.documentId,
        blobVersion: response.body.etag.replace(/^"|"$/g, '') };
    } catch { return { index, uploadKey, queryTerm, expectedSha256, startedAt, finishedAt: now(), attempted, status, accepted: false }; }
    finally { if (attempted) active--; }
  }));
  if (uploads.some(item => !item.accepted) || maximumActiveSubmissions !== 5) {
    return { succeeded: false, processingOverlapClaimed: false, maximumActiveSubmissions, uploads, warmup: [], queries: [], queriesNotRun: 100 };
  }
  assert.equal(new Set(uploads.map(item => item.documentId)).size, 5, 'Concurrent sources share a document identity');
  const documents = await Promise.all(uploads.map(async source => {
    try {
      let metadata;
      for (;;) {
        const response = await request(`/documents/${source.documentId}`, { method: 'GET', timeoutMs: Math.min(15000, remaining()) });
        assert.equal(response.status, 200);
        metadata = response.body;
        if (metadata?.scan_status === 'CLEAN' && metadata.content_sha256 === source.expectedSha256
          && metadata.blob_version === source.blobVersion) break;
        await sleep(Math.min(500, remaining()));
      }
      const probe = { tenantId, documentId: source.documentId, sha256: source.expectedSha256, kind: 'clean',
        revisionId: metadata.revision_id, blobVersion: source.blobVersion, expectedText: source.expectedText, deadline };
      const engines = await readCleanEvidence(probe), logical = await readLogicalState(probe), search = await readRawSearch(probe);
      assert.equal(engines.individualEngineVerified, true);
      assert.equal(engines.revisionId, probe.revisionId); assert.equal(engines.blobVersion, probe.blobVersion);
      assert.deepEqual(engines.engines.map(item => item.engine).sort(), ['clamav', 'yara']);
      assert.ok(engines.engines.every(item => item.status === 'clean'));
      assert.equal(logical.complete, true); assert.equal(logical.documentCount, 1);
      assert.equal(logical.revisionId, probe.revisionId); assert.equal(logical.blobVersion, probe.blobVersion);
      assert.equal(search.succeeded, true); assert.equal(search.directlyObserved, true);
      assert.equal(search.documentId, source.documentId); assert.equal(search.revisionId, probe.revisionId);
      assert.equal(search.absent, false); remaining();
      return { succeeded: true, documentId: source.documentId, revisionId: probe.revisionId, engines, logical, search };
    } catch { return { succeeded: false, documentId: source.documentId }; }
  }));
  if (documents.some(item => !item.succeeded)) return { succeeded: false, processingOverlapClaimed: false,
    maximumActiveSubmissions, uploads, documents, warmup: [], queries: [], queriesNotRun: 100 };
  const queries = [marker, ...uploads.map(item => item.queryTerm)];
  async function query(sample, warmup) {
    const queryIndex = sample % queries.length, startedAt = now(); let attempted = false, status;
    try {
      const timeoutMs = Math.min(15000, remaining()); attempted = true;
      const response = await request(`/search?q=${encodeURIComponent(queries[queryIndex])}`, { method: 'GET', timeoutMs });
      status = response.status;
      assert.equal(response.status, 200); assert.ok(now() < deadline);
      const expectedIds = (queryIndex === 0 ? uploads : [uploads[queryIndex - 1]]).map(item => item.documentId).sort();
      assert.ok(Array.isArray(response.body?.results));
      assert.deepEqual(response.body.results.map(item => item.documentId).sort(), expectedIds);
      for (const item of response.body.results) assert.equal(item.revisionId, documents.find(doc => doc.documentId === item.documentId).revisionId);
      return { sample, queryIndex, warmup, attempted, succeeded: true, status: response.status,
        startedAt, finishedAt: now(), elapsedMs: now() - startedAt, expectedDocumentIds: expectedIds };
    } catch { return { sample, queryIndex, warmup, attempted, status, succeeded: false, startedAt, finishedAt: now() }; }
  }
  const warmup = [];
  for (let i = 0; i < queries.length; i++) warmup.push(await query(i, true));
  const measured = [];
  for (let i = 0; i < 100; i += 5) measured.push(...await Promise.all(Array.from({ length: 5 }, (_, offset) => query(i + offset, false))));
  return { succeeded: warmup.every(item => item.succeeded) && measured.every(item => item.succeeded),
    processingOverlapClaimed: false, stableLatencyClaimed: false, maximumActiveSubmissions,
    queryConcurrency: 5, uploads, documents, warmup, queries: measured, queriesNotRun: measured.filter(item => !item.attempted).length };
}
