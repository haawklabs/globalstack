import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { verifyDocumentConcurrentFlow } from './document-concurrent-flow.mjs';

function fixture() {
  const records = [], uploadKeys = Array.from({ length: 5 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
  let release; const allSubmitted = new Promise(resolve => { release = resolve; });
  const options = { tenantId: 'tenant', uploadKeys, batchKey: '11111111-1111-4111-8111-111111111111', deadline: Date.now() + 3000,
    request: async (path, supplied) => {
      if (supplied.method === 'POST') {
        const index = uploadKeys.indexOf(supplied.headers['idempotency-key']);
        const row = { documentId: uploadKeys[index], revisionId: `revision-${index}`, text: supplied.body.toString(),
          sha256: createHash('sha256').update(supplied.body).digest('hex'), version: `v${index}` };
        records.push(row);
        if (records.length === 5) release();
        await allSubmitted;
        return { status: 202, body: { ...row, etag: row.version } };
      }
      if (path.startsWith('/search?')) {
        const query = new URL(path, 'https://pilot').searchParams.get('q');
        assert.ok(query.length <= 40, 'Query exceeds the public API word limit');
        return { status: 200, body: { results: records.filter(row => row.text.split(' ').includes(query))
          .map(({ documentId, revisionId }) => ({ documentId, revisionId })) } };
      }
      const row = records.find(row => path.endsWith(row.documentId));
      return { status: 200, body: { scan_status: 'CLEAN', content_sha256: row.sha256,
        blob_version: row.version, revision_id: row.revisionId } };
    },
    readCleanEvidence: async probe => ({ individualEngineVerified: true, revisionId: probe.revisionId, blobVersion: probe.blobVersion,
      engines: [{ engine: 'clamav', status: 'clean' }, { engine: 'yara', status: 'clean' }] }),
    readLogicalState: async probe => ({ complete: true, documentCount: 1, revisionId: probe.revisionId, blobVersion: probe.blobVersion }),
    readRawSearch: async probe => ({ succeeded: true, directlyObserved: true, documentId: probe.documentId,
      revisionId: probe.revisionId, absent: false }),
  };
  return { options };
}

test('five submissions overlap and all measured queries check individual identities and revisions', async () => {
  const result = await verifyDocumentConcurrentFlow(fixture().options);
  assert.equal(result.succeeded, true);
  assert.equal(result.maximumActiveSubmissions, 5);
  assert.equal(result.queries.length, 100);
  assert.equal(result.warmup.length, 6);
  assert.equal(result.processingOverlapClaimed, false);
  assert.equal(result.stableLatencyClaimed, false);
  assert.ok(result.queries.every(item => item.attempted && item.succeeded));
});

test('mixed query revisions remain failed samples instead of being replaced', async () => {
  const f = fixture(), original = f.options.request;
  f.options.request = async (path, supplied) => {
    const response = await original(path, supplied);
    if (path.startsWith('/search?')) response.body.results[0].revisionId = 'wrong-revision';
    return response;
  };
  const result = await verifyDocumentConcurrentFlow(f.options);
  assert.equal(result.succeeded, false);
  assert.equal(result.queries.length, 100);
  assert.ok(result.queries.every(item => item.attempted && !item.succeeded && item.status === 200));
});

// These sources use fuzzy search, so per-document terms must differ by more
// than the accepted one-edit tolerance as well as fit the public API limit.
test('batch and individual query words fit the API and remain distinct under fuzzy matching', async () => {
  const result = await verifyDocumentConcurrentFlow(fixture().options);
  const terms = result.uploads.map(item => item.queryTerm);
  function distance(a, b) {
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 0; i < a.length; i++) {
      const next = [i + 1];
      for (let j = 0; j < b.length; j++) next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + Number(a[i] !== b[j])));
      row = next;
    }
    return row[b.length];
  }
  for (let i = 0; i < terms.length; i++) {
    assert.ok(terms[i].length <= 40);
    for (let j = 0; j < i; j++) assert.ok(distance(terms[i], terms[j]) > 2);
  }
  assert.equal(result.succeeded, true);
});
