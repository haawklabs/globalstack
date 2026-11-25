import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadDocumentLatencyFixtures } from './document-latency-fixtures.mjs';
import { documentIdentity } from './document-app/repository.mjs';
import { verifyDocumentLatency, documentLatencyPercentile } from './document-latency-flow.mjs';

async function fixture({ failSearchNumber, missingPublicationTime = false, transientUnresolved = false } = {}) {
  const { fixtures } = await loadDocumentLatencyFixtures(), rows = new Map();
  let clock = 100000, searches = 0;
  const options = { fixtures, runId: '123456abcdef', storageEndpoint: 'https://storage.blob.core.windows.net',
    tenantId: 'tenant', principalId: 'principal', startupEvidence: { scope: 'Synthetic unit-test startup context' },
    deadline: 10000000, now: () => clock, monotonic: () => clock, sleep: async ms => { clock += ms; },
    request: async (path, supplied) => {
      clock++; await Promise.resolve();
      if (supplied.method === 'POST') {
        const name = supplied.headers['x-document-name'], key = supplied.headers['idempotency-key'];
        const url = `${options.storageEndpoint}/landing/tenant/principal/${key}/${name}`, documentId = documentIdentity('tenant', url);
        const f = fixtures[Number(/-(\d+)\./.exec(name)[1])];
        rows.set(documentId, { documentId, fixture: f, sha256: f.revisions[0].sha256, text: f.revisions[0].expectedText,
          etag: '"v1"', revisionId: `${documentId}-v1`, deleted: false });
        return { status: 202, body: { documentId, sha256: f.revisions[0].sha256, etag: '"v1"' } };
      }
      if (path.startsWith('/search?')) {
        if (++searches === failSearchNumber) return { status: 503 };
        const q = new URL(path, 'https://pilot').searchParams.get('q');
        return { status: 200, body: { results: [...rows.values()].filter(row => !row.deleted && row.fixture.word === q)
          .map(row => ({ documentId: row.documentId, revisionId: row.revisionId, snippet: row.text,
            pages: [{ method: row.fixture.expectedMethod, page: row.fixture.expectedPage }] })) } };
      }
      const row = rows.get(path.split('/').at(-1)); assert.ok(row);
      if (supplied.method === 'PUT') {
        assert.equal(supplied.headers['if-match'], row.etag);
        assert.equal(createHash('sha256').update(supplied.body).digest('hex'), row.fixture.revisions[1].sha256);
        row.sha256 = row.fixture.revisions[1].sha256; row.text = row.fixture.revisions[1].expectedText;
        row.etag = '"v2"'; row.revisionId = `${row.documentId}-v2`;
        return { status: 202, body: { documentId: row.documentId, sha256: row.sha256, etag: row.etag } };
      }
      if (supplied.method === 'DELETE') { assert.equal(supplied.headers['if-match'], row.etag); row.deleted = true; return { status: 202 }; }
      if (transientUnresolved) { transientUnresolved = false; return { status: 200, body: { scan_status: 'UNRESOLVED' } }; }
      return row.deleted ? { status: 404 } : { status: 200, body: { scan_status: 'CLEAN', content_sha256: row.sha256,
        blob_version: row.etag.replaceAll('"', ''), revision_id: row.revisionId } };
    },
    readEventReceipt: async source => ({ directlyObserved: true, documentId: source.documentId, blobVersion: source.etag.replaceAll('"', ''),
      ...(!missingPublicationTime ? { eventPublishedAt: new Date(source.uploadStartedAt).toISOString() } : {}) }),
    readCleanEvidence: async probe => ({ individualEngineVerified: true, revisionId: probe.revisionId, blobVersion: probe.blobVersion }),
    readRawSearch: async probe => ({ succeeded: true, directlyObserved: true, absent: Boolean(probe.absent),
      documentId: probe.documentId, revisionId: probe.revisionId }),
  };
  return Object.assign(options, { rows });
}

test('three full batches retain all original, update, deletion and query measurements', async () => {
  const r = await verifyDocumentLatency(await fixture());
  assert.equal(r.succeeded, true); assert.equal(r.batches.length, 3);
  for (const b of r.batches) {
    assert.equal(b.maximumActiveUploads, 5); assert.equal(b.maximumActiveQueries, 5);
    for (const name of ['uploads', 'documents', 'warmup', 'updates', 'deletions']) assert.equal(b[name].length, 24);
    assert.equal(b.queries.length, 100); assert.ok(b.queries.every(q => q.attempted && q.succeeded));
    assert.equal(b.metrics.eligibleTextDocuments, 18); assert.equal(b.metrics.eligibleScannedDocuments, 6);
  }
});

test('a measured failed query is retained rather than replaced or removed from the percentile', async () => {
  const r = await verifyDocumentLatency(await fixture({ failSearchNumber: 49 }));
  assert.equal(r.succeeded, false); const b = r.batches[0];
  assert.equal(b.queries.length, 100); assert.equal(b.metrics.queryFailures, 1);
  assert.equal(b.queries[0].succeeded, false); assert.equal(b.queries[0].attempted, true);
  assert.equal(b.metrics.httpFailures, 1); assert.equal(b.succeeded, false);
});

test('missing original publication times cannot establish ingestion latency', async () => {
  const r = await verifyDocumentLatency(await fixture({ missingPublicationTime: true }));
  assert.equal(r.succeeded, false);
  assert.ok(r.batches.every(b => b.documents.length === 24 && b.documents.every(d => !d.succeeded)));
  assert.ok(r.batches.every(b => b.queries.length === 100 && b.queries.every(q => !q.attempted && !q.succeeded)));
});

test('documents that fail measurement are removed before the next batch', async () => {
  const options = await fixture({ missingPublicationTime: true });
  const r = await verifyDocumentLatency(options);
  assert.equal(r.succeeded, false);
  assert.ok(r.batches.every(b => b.cleanup.length === 24 && b.cleanup.every(item => item.status === 202)));
  assert.equal(options.rows.size, 72); assert.ok([...options.rows.values()].every(row => row.deleted));
});

test('successfully deleted documents need no cleanup', async () => {
  const r = await verifyDocumentLatency(await fixture());
  assert.ok(r.batches.every(b => b.cleanup.length === 0));
});

test('failed samples remain unbounded at the nearest-rank percentile', () => {
  const samples = Array.from({ length: 100 }, (_, i) => ({ succeeded: true, elapsedMs: i + 1 }));
  assert.equal(documentLatencyPercentile(samples), 95);
  for (let i = 0; i < 6; i++) samples[i] = { succeeded: false };
  assert.equal(documentLatencyPercentile(samples), null);
  assert.throws(() => documentLatencyPercentile([]));
});


test('a transient unresolved state is retained while the declared visibility window remains open', async () => {
  const r = await verifyDocumentLatency(await fixture({ transientUnresolved: true }));
  assert.equal(r.succeeded, true);
  assert.ok(r.observations.some(row => row.phase === 'visibility-state' && row.metadataScanStatus === 'UNRESOLVED'));
  assert.equal(r.batches[0].documents.length, 24);
});
