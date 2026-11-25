import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDocumentBlobIndexer } from './document-blob-indexer-probe.mjs';

function fixture() {
  let clock = 100000;
  const requests = [], source = { documentId: '11111111-1111-4111-8111-111111111111',
    uploadKey: '22222222-2222-4222-8222-222222222222', revisionId: 'a'.repeat(64), expectedText: 'checked document' };
  const options = { source, runId: '012345abcdef', deadline: clock + 10000, now: () => clock,
    sleep: async ms => { clock += ms; },
    readWorkerConfiguration: async () => ({ status: 200, body: { searchIndex: 'documents' } }),
    readProjection: async () => ({ status: 200, bodySha256: 'b'.repeat(64), body: {
      document_id: source.documentId, revision_id: source.revisionId, root_correlation_id: source.uploadKey,
      extracted_text: source.expectedText, deleted: 'false', scan_status: 'CLEAN' } }),
    searchRequest: async (path, options = {}) => {
      requests.push({ path, ...options });
      if (path.includes('/search.status')) return { status: 200, body: { name: 'projection-proof-indexer-012345abcdef',
        lastResult: { status: 'success', itemsProcessed: 1, itemsFailed: 0, errors: [],
          startTime: new Date(clock).toISOString(), endTime: new Date(clock).toISOString() } } };
      if (path.includes('/docs/search')) return { status: 200, body: { value: [{ document_id: source.documentId,
        revision_id: source.revisionId, extracted_text: source.expectedText }] } };
      if (path.includes('/search.run')) return { status: 202 };
      return { status: options.method === 'PUT' ? 201 : 404 };
    },
  };
  return { options, requests };
}

test('a worker projection reaches a newly created destination distinct from its push index', async () => {
  const f = fixture(), result = await verifyDocumentBlobIndexer(f.options);
  assert.equal(result.succeeded, true);
  assert.equal(result.configuredPushIndex, 'documents');
  assert.equal(f.requests.find(request => request.body?.targetIndexName).body.targetIndexName, result.indexName);
  assert.ok(f.requests.at(-1).path.includes(result.indexName));
});

test('an unrelated or stale worker projection is rejected before creating anything', async () => {
  const f = fixture(), read = f.options.readProjection;
  f.options.readProjection = async () => { const response = await read(); response.body.revision_id = 'c'.repeat(64); return response; };
  await assert.rejects(verifyDocumentBlobIndexer(f.options)); assert.equal(f.requests.length, 0);
});

test('preexisting destination names are not overwritten', async () => {
  const f = fixture();
  f.options.searchRequest = async () => ({ status: 200 });
  await assert.rejects(verifyDocumentBlobIndexer(f.options));
});

test('a successful job response without processed data cannot pass', async () => {
  const f = fixture(), request = f.options.searchRequest;
  f.options.searchRequest = async (path, options) => {
    const response = await request(path, options);
    if (path.includes('/search.status')) response.body.lastResult.itemsProcessed = 0;
    return response;
  };
  await assert.rejects(verifyDocumentBlobIndexer(f.options), /deadline exhausted/);
});

test('failed indexed items cannot be hidden by a successful overall job status', async () => {
  const f = fixture(), request = f.options.searchRequest;
  f.options.searchRequest = async (path, options) => {
    const response = await request(path, options);
    if (path.includes('/search.status')) response.body.lastResult.itemsFailed = 1;
    return response;
  };
  await assert.rejects(verifyDocumentBlobIndexer(f.options));
});

test('query visibility may lag successful indexing without losing the empty observation', async () => {
  const f = fixture(), request = f.options.searchRequest, observed = []; let queries = 0;
  f.options.observe = event => observed.push(event);
  f.options.searchRequest = async (path, options) => {
    const response = await request(path, options);
    if (path.includes('/docs/search') && queries++ === 0) response.body.value = [];
    return response;
  };
  assert.equal((await verifyDocumentBlobIndexer(f.options)).succeeded, true);
  assert.equal(queries, 2);
  assert.equal(observed.filter(event => event.path.includes('/docs/search'))[0].body.value.length, 0);
});
