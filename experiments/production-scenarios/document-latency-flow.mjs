import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { documentIdentity } from './document-app/repository.mjs';

const methods = { txt: 'utf8', pdf: 'pdf_text', docx: 'docx_xml', scan: 'tesseract_eng' };
const trimEtag = value => value.replace(/^"|"$/g, '');

// Failed and unattempted requests remain in the distribution as unbounded
// observations. A JSON null percentile means that its rank is unbounded.
export function documentLatencyPercentile(samples, fraction = 0.95) {
  assert.ok(samples.length > 0 && fraction > 0 && fraction <= 1);
  const values = samples.map(sample => sample.succeeded && Number.isFinite(sample.elapsedMs) && sample.elapsedMs >= 0
    ? sample.elapsedMs : Infinity).sort((a, b) => a - b);
  const value = values[Math.ceil(values.length * fraction) - 1];
  return Number.isFinite(value) ? value : null;
}

async function pool(items, work, concurrency = 5) {
  const results = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) { const index = next++; if (index >= items.length) return; results[index] = await work(items[index], index); }
  }));
  return results;
}

// This observer uses public application mutations and searches. Receipts and
// direct Search reads are independent source/revision and absence checks.
export async function verifyDocumentLatency({ fixtures, runId, request, storageEndpoint, tenantId, principalId,
  readEventReceipt, readCleanEvidence, readRawSearch, startupEvidence, deadline, now = Date.now, monotonic = () => performance.now(),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), observe = () => {}, retainFailure = async () => {} }) {
  assert.equal(fixtures.length, 24); assert.match(runId, /^[a-f0-9]{12}$/);
  for (const format of Object.keys(methods)) assert.equal(fixtures.filter(item => item.format === format).length, 6);
  assert.ok(startupEvidence && typeof startupEvidence === 'object', 'Retain separate startup observations');
  for (const fn of [request, readEventReceipt, readCleanEvidence, readRawSearch]) assert.equal(typeof fn, 'function');
  assert.ok(Number.isFinite(deadline) && deadline > now());
  const observations = [], batches = [];
  const emit = event => { const row = { at: now(), ...event }; observations.push(row); observe(row); };
  const remaining = limit => { assert.ok(now() < limit, 'Latency observation deadline exhausted'); return limit - now(); };
  const send = async (path, options, context, limit = deadline) => {
    const startedAt = now(), startedTick = monotonic(); let attempted = false, response;
    try {
      const timeoutMs = Math.min(15000, remaining(limit)); attempted = true;
      response = await request(path, { ...options, timeoutMs }); remaining(limit);
      emit({ ...context, phase: 'http', method: options.method, path, attempted, status: response.status,
        startedAt, finishedAt: now(), elapsedMs: monotonic() - startedTick });
      return response;
    } catch (error) {
      emit({ ...context, phase: 'http', method: options.method, path, attempted, status: response?.status,
        startedAt, finishedAt: now(), elapsedMs: monotonic() - startedTick, failed: true, errorName: error.name });
      throw error;
    }
  };
  const protect = async (context, work) => {
    try { return await work(); }
    catch (error) { await retainFailure(error, context); return { ...context, succeeded: false, errorName: error.name }; }
  };
  for (let batchIndex = 0; batchIndex < 3; batchIndex++) {
    const batch = { index: batchIndex, startedAt: now(), uploadConcurrency: 5, queryConcurrency: 5,
      maximumActiveUploads: 0, maximumActiveQueries: 0, uploads: [], documents: [], warmup: [], queries: [], updates: [], deletions: [] };
    batches.push(batch); let activeUploads = 0, activeQueries = 0;
    // Latest accepted blob ETag per document, so failed documents can still be removed after timing ends.
    const latestEtag = new Map();
    const inputs = fixtures.map((fixture, index) => {
      const queryTerm = fixture.word; assert.ok(queryTerm.length <= 40);
      const name = `latency-${runId}-${batchIndex}-${index}.${fixture.name.split('.').at(-1)}`, uploadKey = randomUUID();
      const blobUrl = `${storageEndpoint.replace(/\/$/, '')}/landing/${tenantId}/${principalId}/${uploadKey}/${name}`;
      return { fixture, index, queryTerm, name, uploadKey, blobUrl };
    });
    batch.uploads = await pool(inputs, (input, index) => protect({ batchIndex, index, phase: 'upload' }, async () => {
      const revision = input.fixture.revisions[0], uploadStartedAt = now();
      try {
        activeUploads++; batch.maximumActiveUploads = Math.max(batch.maximumActiveUploads, activeUploads);
        const response = await send('/documents', { method: 'POST', body: revision.bytes, headers: {
          'content-type': input.fixture.mediaType, 'x-document-name': input.name, 'idempotency-key': input.uploadKey,
        } }, { batchIndex, index, operation: 'upload' });
        assert.equal(response.status, 202); assert.equal(response.body?.sha256, revision.sha256);
        assert.equal(response.body.documentId, documentIdentity(tenantId, input.blobUrl));
        assert.equal(typeof response.body.etag, 'string'); assert.ok(response.body.etag.length > 0);
        latestEtag.set(index, { documentId: response.body.documentId, etag: response.body.etag });
        return { succeeded: true, index, documentId: response.body.documentId, blobUrl: input.blobUrl,
          uploadKey: input.uploadKey, uploadStartedAt, etag: response.body.etag, sha256: revision.sha256 };
      } finally { activeUploads--; }
    }));
    const visible = async (input, source, revision, limit, operation) => {
      const context = { batchIndex, index: input.index, operation };
      const receipt = await readEventReceipt({ ...source, deadline: limit, requirePublishedTime: true }); remaining(limit);
      assert.equal(receipt.directlyObserved, true); assert.equal(receipt.documentId, source.documentId);
      assert.equal(receipt.blobVersion, trimEtag(source.etag));
      const publishedAt = Date.parse(receipt.eventPublishedAt);
      assert.ok(Number.isFinite(publishedAt) && publishedAt >= source.uploadStartedAt - 5000);
      for (;;) {
        const metadata = await send(`/documents/${source.documentId}`, { method: 'GET' }, context, limit);
        const search = await send(`/search?q=${input.queryTerm}`, { method: 'GET' }, context, limit);
        assert.equal(metadata.status, 200); assert.equal(search.status, 200); assert.ok(Array.isArray(search.body?.results));
        const hit = search.body.results.find(item => item.documentId === source.documentId), state = metadata.body;
        emit({ ...context, phase: 'visibility-state', documentId: source.documentId, expectedHash: revision.sha256,
          metadataScanStatus: state?.scan_status, metadataHash: state?.content_sha256, metadataVersion: state?.blob_version,
          metadataRevision: state?.revision_id, searchResults: search.body.results.map(item => ({ documentId: item.documentId, revisionId: item.revisionId })) });
        if (state?.scan_status === 'CLEAN' && state.content_sha256 === revision.sha256
          && state.blob_version === trimEtag(source.etag) && hit?.revisionId === state.revision_id) {
          assert.equal(search.body.results.length, 1, 'Latency query matched a different source');
          assert.ok(hit.snippet?.includes(revision.expectedText));
          assert.ok(hit.pages?.some(page => page.method === input.fixture.expectedMethod && page.page === input.fixture.expectedPage));
          const observedAt = now(); assert.ok(observedAt >= publishedAt, 'Clock ordering cannot establish event latency');
          const probe = { documentId: source.documentId, tenantId, sha256: revision.sha256, kind: 'clean',
            revisionId: state.revision_id, blobVersion: state.blob_version, expectedText: revision.expectedText, deadline: limit };
          const engines = await readCleanEvidence(probe); remaining(limit);
          assert.equal(engines.individualEngineVerified, true); assert.equal(engines.revisionId, state.revision_id);
          assert.equal(engines.blobVersion, state.blob_version);
          const raw = await readRawSearch(probe); remaining(limit);
          assert.equal(raw.succeeded, true); assert.equal(raw.directlyObserved, true); assert.equal(raw.absent, false);
          assert.equal(raw.revisionId, state.revision_id); assert.equal(raw.documentId, source.documentId);
          return { succeeded: true, index: input.index, format: input.fixture.format, documentId: source.documentId,
            revisionId: state.revision_id, blobVersion: state.blob_version, publishedAt: receipt.eventPublishedAt,
            observedAt, elapsedMs: observedAt - publishedAt, mutationStartedAt: source.uploadStartedAt,
            mutationElapsedMs: observedAt - source.uploadStartedAt, receipt, engines, rawSearch: raw };
        }
        assert.ok(!['DETECTED', 'DELETED'].includes(state?.scan_status), 'Performance input did not remain clean');
        await sleep(Math.min(500, remaining(limit)));
      }
    };
    batch.documents = await pool(inputs, (input, index) => protect({ batchIndex, index, format: input.fixture.format, phase: 'visibility' }, async () => {
      const source = batch.uploads[index]; assert.equal(source.succeeded, true);
      const limit = Math.min(deadline, source.uploadStartedAt + (input.fixture.format === 'scan' ? 150000 : 90000));
      return visible(input, source, input.fixture.revisions[0], limit, 'visibility');
    }));
    const query = async (sample, warmup) => protect({ batchIndex, sample, warmup, phase: 'query' }, async () => {
      const index = sample % inputs.length, source = batch.documents[index]; assert.equal(source.succeeded, true);
      const startedAt = now(), startedTick = monotonic(); let response;
      try {
        activeQueries++; batch.maximumActiveQueries = Math.max(batch.maximumActiveQueries, activeQueries);
        response = await send(`/search?q=${inputs[index].queryTerm}`, { method: 'GET' }, { batchIndex, sample, warmup, operation: 'query' });
      } finally { activeQueries--; }
      const finishedAt = now();
      assert.equal(response.status, 200); assert.equal(response.body?.results?.length, 1);
      assert.equal(response.body.results[0].documentId, source.documentId); assert.equal(response.body.results[0].revisionId, source.revisionId);
      return { succeeded: true, batchIndex, sample, index, warmup, startedAt, finishedAt, elapsedMs: monotonic() - startedTick };
    });
    batch.warmup = await pool(Array.from({ length: 24 }, (_, i) => i), sample => query(sample, true));
    batch.queries = (await pool(Array.from({ length: 100 }, (_, i) => i), sample => query(sample, false)))
      .map((item, sample) => ({ ...item, attempted: observations.some(row => row.batchIndex === batchIndex
        && row.phase === 'http' && row.operation === 'query' && row.sample === sample && row.warmup === false && row.attempted) }));
    batch.updates = await pool(inputs, (input, index) => protect({ batchIndex, index, phase: 'update' }, async () => {
      const source = batch.uploads[index]; assert.equal(batch.documents[index].succeeded, true);
      const revision = input.fixture.revisions[1], uploadStartedAt = now(), limit = Math.min(deadline, uploadStartedAt + 90000);
      const response = await send(`/documents/${source.documentId}`, { method: 'PUT', body: revision.bytes,
        headers: { 'content-type': input.fixture.mediaType, 'if-match': source.etag } }, { batchIndex, index, operation: 'update' }, limit);
      assert.equal(response.status, 202); assert.equal(response.body?.sha256, revision.sha256);
      assert.equal(response.body.documentId, source.documentId); assert.equal(typeof response.body.etag, 'string');
      assert.notEqual(response.body.etag, source.etag);
      latestEtag.set(index, { documentId: source.documentId, etag: response.body.etag });
      return { ...await visible(input, { ...source, uploadStartedAt, etag: response.body.etag, sha256: revision.sha256 }, revision, limit, 'update-visibility'), etag: response.body.etag };
    }));
    batch.deletions = await pool(inputs, (input, index) => protect({ batchIndex, index, phase: 'delete' }, async () => {
      const source = batch.uploads[index], update = batch.updates[index]; assert.equal(update.succeeded, true);
      const startedAt = now(), limit = Math.min(deadline, startedAt + 90000), context = { batchIndex, index, operation: 'delete' };
      const response = await send(`/documents/${source.documentId}`, { method: 'DELETE', headers: { 'if-match': update.etag } }, context, limit);
      assert.equal(response.status, 202);
      for (;;) {
        const metadata = await send(`/documents/${source.documentId}`, { method: 'GET' }, context, limit);
        const search = await send(`/search?q=${input.queryTerm}`, { method: 'GET' }, context, limit);
        assert.ok([200, 404].includes(metadata.status)); assert.equal(search.status, 200); assert.ok(Array.isArray(search.body?.results));
        if (metadata.status === 404 && search.body.results.length === 0) break;
        await sleep(Math.min(500, remaining(limit)));
      }
      const raw = await readRawSearch({ documentId: source.documentId, absent: true, deadline: limit }); remaining(limit);
      assert.equal(raw.succeeded, true); assert.equal(raw.directlyObserved, true); assert.equal(raw.absent, true);
      const finishedAt = now();
      return { succeeded: true, index, documentId: source.documentId, startedAt, finishedAt, elapsedMs: finishedAt - startedAt, rawSearch: raw };
    }));
    // Unmeasured cleanup: failed documents would otherwise stay indexed and match later batches' queries.
    batch.cleanup = [];
    for (const [index, { documentId, etag }] of latestEtag) {
      if (batch.deletions[index]?.succeeded) continue;
      const limit = Math.min(deadline, now() + 180000), context = { batchIndex, index, operation: 'cleanup' };
      const response = await send(`/documents/${documentId}`, { method: 'DELETE', headers: { 'if-match': etag } }, context, limit);
      assert.ok([202, 404].includes(response.status), 'Failed latency document could not be removed');
      for (;;) {
        const metadata = await send(`/documents/${documentId}`, { method: 'GET' }, context, limit);
        const search = await send(`/search?q=${inputs[index].queryTerm}`, { method: 'GET' }, context, limit);
        assert.equal(search.status, 200); assert.ok(Array.isArray(search.body?.results));
        if (metadata.status === 404 && !search.body.results.some(item => item.documentId === documentId)) break;
        await sleep(Math.min(1000, remaining(limit)));
      }
      batch.cleanup.push({ index, documentId, status: response.status });
    }
    const text = batch.documents.filter(item => item.format !== 'scan'), scan = batch.documents.filter(item => item.format === 'scan');
    const textWithinTarget = text.filter(item => item.succeeded && item.elapsedMs <= 60000).length;
    batch.metrics = { eligibleTextDocuments: 18, textWithinTarget, textVisibilityFraction: textWithinTarget / 18,
      eligibleScannedDocuments: 6, scannedWithinTarget: scan.filter(item => item.succeeded && item.elapsedMs <= 120000).length,
      querySamples: 100, queryFailures: batch.queries.filter(item => !item.succeeded).length,
      queryP95IncludingFailuresMs: documentLatencyPercentile(batch.queries),
      updateWithinTarget: batch.updates.filter(item => item.succeeded && item.mutationElapsedMs <= 60000).length,
      deleteWithinTarget: batch.deletions.filter(item => item.succeeded && item.elapsedMs <= 60000).length };
    const measuredHttp = observations.filter(row => row.batchIndex === batchIndex && row.phase === 'http');
    batch.metrics.httpFailures = measuredHttp.filter(row => row.failed || row.status >= 500).length;
    const m = batch.metrics;
    batch.succeeded = m.textVisibilityFraction >= 0.95 && m.scannedWithinTarget === 6 && m.queryFailures === 0
      && m.queryP95IncludingFailuresMs !== null && m.queryP95IncludingFailuresMs < 1000
      && m.updateWithinTarget === 24 && m.deleteWithinTarget === 24 && m.httpFailures === 0
      && batch.warmup.every(item => item.succeeded) && batch.maximumActiveUploads === 5 && batch.maximumActiveQueries === 5;
    batch.finishedAt = now(); emit({ phase: 'batch-completed', batchIndex, succeeded: batch.succeeded, metrics: batch.metrics });
  }
  return { succeeded: batches.every(batch => batch.succeeded), scope: 'Three repeated 24-document pilot batches. No enterprise throughput or universal latency claim.',
    timeBasis: 'Ingestion from original validated BlobCreated time to first observed matching public result. Update and deletion targets use earlier public mutation-start time as a conservative bound.',
    percentileMethod: 'Nearest rank, with failed or unattempted measured queries assigned an unbounded duration; null denotes an unbounded percentile.',
    startupEvidence, coldStartIncludedInWarmDistribution: false, batches, observations };
}
