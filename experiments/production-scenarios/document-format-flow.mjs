import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export async function loadDocumentFormatFixtures() {
  const bytes = await readFile(new URL('./fixtures/document-formats/fixtures.json', import.meta.url));
  const manifest = JSON.parse(bytes);
  assert.deepEqual(manifest.fixtures.map(item => item.name), ['text.txt', 'text.pdf', 'text.docx', 'scan.pdf']);
  const fixtures = manifest.fixtures.map(item => {
    const bytes = Buffer.from(item.base64, 'base64');
    assert.equal(createHash('sha256').update(bytes).digest('hex'), item.sha256);
    assert.ok(bytes.length > 0 && bytes.length <= 10 * 1024 ** 2);
    return { ...item, bytes };
  });
  return { fixtures, manifestSha256: createHash('sha256').update(bytes).digest('hex'),
    generatorImageConfigId: manifest.generatorImageConfigId };
}

// Upload actual format bytes through the public API, then read their extracted
// text and provenance through search. No direct SQL or Search writes are allowed.
export async function verifyDocumentFormatFlow({ fixtures, request, readCleanEvidence,
  uploadKeys = fixtures.map(() => randomUUID()), timeoutMs = 90000,
  now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  assert.equal(uploadKeys.length, fixtures.length);
  assert.equal(new Set(uploadKeys).size, uploadKeys.length);
  assert.equal(typeof readCleanEvidence, 'function');
  const deadline = now() + timeoutMs, outcomes = [];
  const boundedRequest = async (path, options) => {
    assert.ok(now() < deadline, 'Format probe reached its deadline');
    const result = await request(path, { ...options, timeoutMs: Math.min(30000, deadline - now()) });
    assert.ok(now() < deadline, 'Format HTTP observation exceeded its deadline');
    return result;
  };
  for (const [index, fixture] of fixtures.entries()) {
    assert.ok(now() < deadline, 'Format probe reached its deadline');
    const upload = await boundedRequest('/documents', { method: 'POST', body: fixture.bytes,
      headers: { 'content-type': fixture.mediaType, 'x-document-name': fixture.name, 'idempotency-key': uploadKeys[index] } });
    assert.equal(upload.status, 202, `${fixture.name} was not accepted`);
    assert.equal(upload.body?.sha256, fixture.sha256, 'Uploaded format hash differs');
    assert.match(upload.body?.documentId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
    const documentId = upload.body.documentId;
    for (;;) {
      const metadata = await boundedRequest(`/documents/${documentId}`, { method: 'GET' });
      const search = await boundedRequest('/search?q=Revenue', { method: 'GET' });
      assert.equal(metadata.status, 200);
      assert.equal(search.status, 200);
      const hit = search.body?.results?.find(item => item.documentId === documentId);
      if (metadata.body?.scan_status === 'CLEAN' && metadata.body?.content_sha256 === fixture.sha256 && hit) {
        assert.equal(hit.revisionId, metadata.body.revision_id, 'Search hit must match the current extracted revision');
        assert.ok(hit.snippet?.includes(fixture.expectedText), `${fixture.name} did not expose its expected extracted text`);
        assert.ok(hit.pages?.some(page => page.method === fixture.expectedMethod && page.page === fixture.expectedPage),
          `${fixture.name} extraction provenance differs`);
        const engineEvidence = await readCleanEvidence({ documentId, sha256: fixture.sha256, kind: 'clean',
          revisionId: metadata.body.revision_id, blobVersion: metadata.body.blob_version, deadline });
        assert.ok(now() < deadline, 'Format engine observation exceeded its deadline');
        assert.equal(engineEvidence?.individualEngineVerified, true, 'Persisted engine verification is required');
        outcomes.push({ name: fixture.name, documentId, sha256: fixture.sha256, uploadStatus: upload.status,
          expectedTextObserved: true, extractionMethod: fixture.expectedMethod, page: fixture.expectedPage, engineEvidence });
        break;
      }
      assert.ok(!['UNRESOLVED', 'DETECTED', 'DELETED'].includes(metadata.body?.scan_status), `${fixture.name} did not complete clean extraction`);
      assert.ok(now() < deadline, `${fixture.name} extraction did not become searchable`);
      await sleep(500);
    }
  }
  return { succeeded: true, outcomes };
}
