import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { verifyDocumentApiLifecycle } from './document-api-lifecycle.mjs';

const upload = { status: 202, body: { documentId: '22222222-2222-4222-8222-222222222222',
  correlationId: '11111111-1111-4111-8111-111111111111', sha256: 'original', etag: '"original"' } };
function fixture({ updateStuck = false, staleSearch = false, unrelatedResult = false, retainedMetadata = false, staleOriginal = false, missingBaseline = false } = {}) {
  let posts = 0, deleted = false, updatedHash;
  const calls = [];
  const request = async (path, options) => {
    calls.push([options.method, path]);
    if (options.method === 'POST') return ++posts === 1 ? upload : { status: 409 };
    if (options.method === 'PUT') {
      if (options.headers['if-match'] === '"stale-version"') return { status: 412 };
      updatedHash = createHash('sha256').update(options.body).digest('hex');
      return { status: 202, body: { sha256: updatedHash, etag: '"updated"' } };
    }
    if (options.method === 'DELETE') {
      if (options.headers['if-match'] === '"original"') return { status: 412 };
      deleted = true; return { status: 202 };
    }
    if (path === '/search?q=pipelineprobe') return { status: 200, body: { results: (!updatedHash && !missingBaseline) || staleOriginal ? [{ documentId: upload.body.documentId }] : [] } };
    if (path.startsWith('/search')) return { status: 200, body: { results: deleted && !staleSearch ? [] : [{ documentId: unrelatedResult ? 'unrelated' : upload.body.documentId }] } };
    if (deleted && !retainedMetadata) return { status: 404, body: { error: 'document_not_found' } };
    return { status: 200, body: { scan_status: deleted ? 'DELETED' : updateStuck ? 'PENDING' : 'CLEAN', content_sha256: updatedHash, revision_id: updatedHash ? 'updated' : 'original' } };
  };
  return { request, calls };
}

test('accepted updates cannot pass the lifecycle gate without completed processing', async () => {
  const f = fixture({ updateStuck: true });
  await assert.rejects(verifyDocumentApiLifecycle({ request: f.request, upload,
    originalBytes: Buffer.from('original'), timeoutMs: 0 }), /did not reach CLEAN/);
  assert.ok(!f.calls.some(([method]) => method === 'DELETE'));
});

test('deleted metadata cannot pass the lifecycle gate while Search still exposes the document', async () => {
  const f = fixture({ staleSearch: true });
  await assert.rejects(verifyDocumentApiLifecycle({ request: f.request, upload,
    originalBytes: Buffer.from('original'), timeoutMs: 0 }), /did not reach DELETED/);
});


test('an unrelated Search result cannot satisfy an updated document lifecycle', async () => {
  const f = fixture({ unrelatedResult: true });
  await assert.rejects(verifyDocumentApiLifecycle({ request: f.request, upload,
    originalBytes: Buffer.from('original'), timeoutMs: 0 }), /did not reach CLEAN/);
  assert.ok(!f.calls.some(([method]) => method === 'DELETE'));
});

test('public deletion requires metadata absence and an updated document loses its old search terms', async () => {
  const result = await verifyDocumentApiLifecycle({ request: fixture().request, upload, originalBytes: Buffer.from('original') });
  assert.equal(result.afterDelete.metadataHttpStatus, 404);
  assert.equal(result.afterDelete.metadataStatus, 'ABSENT');
  assert.equal(result.afterUpdate.previousSearchCount, 0);
});
for (const [name, options] of [['retained public tombstone', { retainedMetadata: true }], ['stale original search content', { staleOriginal: true }]]) {
  test(`lifecycle rejects ${name}`, async () => {
    await assert.rejects(verifyDocumentApiLifecycle({ request: fixture(options).request, upload,
      originalBytes: Buffer.from('original'), timeoutMs: 0 }), /did not reach/);
  });
}

test('an absent original query cannot establish stale-content removal', async () => {
  const f = fixture({ missingBaseline: true });
  await assert.rejects(verifyDocumentApiLifecycle({ request: f.request, upload, originalBytes: Buffer.from('original') }),
    /Original query must find/);
  assert.ok(!f.calls.some(([method]) => method === 'PUT'));
});


test('lifecycle captures raw Search before update and after update and deletion', async () => {
  const f = fixture(), stages = [];
  const result = await verifyDocumentApiLifecycle({ request: f.request, upload,
    originalBytes: Buffer.from('original'), readRawSearch: async probe => {
      stages.push(probe.stage);
      return { succeeded: true, directlyObserved: true, revisionId: probe.revisionId };
    } });
  assert.deepEqual(stages, ['baseline', 'after-update', 'after-delete']);
  assert.equal(result.rawSearch.baseline.revisionId, 'original');
  assert.equal(result.rawSearch.afterUpdate.revisionId, 'updated');
});

test('raw stale-revision failure prevents public lifecycle success and deletion', async () => {
  const f = fixture();
  await assert.rejects(verifyDocumentApiLifecycle({ request: f.request, upload,
    originalBytes: Buffer.from('original'), readRawSearch: async probe => {
      if (probe.stage === 'after-update') throw new Error('raw stale revision');
      return { succeeded: true, directlyObserved: true, revisionId: probe.revisionId };
    } }), /raw stale revision/);
  assert.ok(!f.calls.some(([method]) => method === 'DELETE'));
});


test('a failure object from the raw callback cannot satisfy lifecycle evidence', async () => {
  await assert.rejects(verifyDocumentApiLifecycle({ request: fixture().request, upload,
    originalBytes: Buffer.from('original'), readRawSearch: async () => ({ succeeded: false }) }), /did not establish/);
});

test('stale event replay occurs after the new revision and before document deletion', async () => {
  const f = fixture(), originalRequest = f.request;
  const request = async (path, options) => {
    const response = await originalRequest(path, options);
    if (path.startsWith('/documents/') && options.method === 'GET' && response.status === 200) response.body.blob_version = 'version2';
    return response;
  };
  const result = await verifyDocumentApiLifecycle({ request, upload, originalBytes: Buffer.from('original'),
    readRawSearch: async probe => ({ succeeded: true, directlyObserved: true, revisionId: probe.revisionId }),
    readStaleEvidence: async probe => {
      assert.equal(probe.revisionId, 'updated'); assert.equal(probe.blobVersion, 'version2');
      assert.equal(probe.expectedText, 'revisionprobe updated document lifecycle content.');
      assert.ok(!f.calls.some(([method]) => method === 'DELETE'));
      return { succeeded: true, staleEventAfterNewerRevision: true };
    } });
  assert.equal(result.staleEvent.succeeded, true);
});

test('a failed stale-event assertion prevents later deletion from hiding the state', async () => {
  const f = fixture(), originalRequest = f.request;
  const request = async (path, options) => {
    const response = await originalRequest(path, options);
    if (path.startsWith('/documents/') && options.method === 'GET' && response.status === 200) response.body.blob_version = 'version2';
    return response;
  };
  await assert.rejects(verifyDocumentApiLifecycle({ request, upload, originalBytes: Buffer.from('original'),
    readRawSearch: async probe => ({ succeeded: true, directlyObserved: true, revisionId: probe.revisionId }),
    readStaleEvidence: async () => ({ succeeded: false }) }));
  assert.ok(!f.calls.some(([method]) => method === 'DELETE'));
});
