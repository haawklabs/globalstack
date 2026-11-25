import assert from 'node:assert/strict';
import test from 'node:test';
import { loadDocumentFormatFixtures, verifyDocumentFormatFlow } from './document-format-flow.mjs';

test('format probe rejects incorrect upload bytes, unrelated hits and invented extraction provenance', async () => {
  const { fixtures } = await loadDocumentFormatFixtures();
  const fixture = fixtures[3], documentId = '11111111-1111-4111-8111-111111111111';
  for (const mode of ['wrong-hash', 'wrong-document', 'wrong-text', 'wrong-method', 'wrong-revision', 'unresolved']) {
    let clock = 0, engineReads = 0;
    await assert.rejects(verifyDocumentFormatFlow({ fixtures: [fixture], now: () => clock, timeoutMs: 5,
      sleep: async () => { clock += 5; }, readCleanEvidence: async () => { engineReads++; },
      request: async (path, options) => {
        if (options.method === 'POST') return { status: 202, body: { documentId, sha256: mode === 'wrong-hash' ? '0'.repeat(64) : fixture.sha256 } };
        if (path.startsWith('/documents/')) return { status: 200, body: { scan_status: mode === 'unresolved' ? 'UNRESOLVED' : 'CLEAN', content_sha256: fixture.sha256, revision_id: 'a'.repeat(64) } };
        return { status: 200, body: { results: [{ documentId: mode === 'wrong-document' ? 'another-document' : documentId,
          snippet: mode === 'wrong-text' ? 'unrelated text' : fixture.expectedText,
          revisionId: (mode === 'wrong-revision' ? 'b' : 'a').repeat(64),
          pages: [{ page: 1, method: mode === 'wrong-method' ? 'pdf_text' : fixture.expectedMethod }] }] } };
      } }));
    assert.equal(engineReads, 0, `${mode} must fail before engine verification`);
  }
});

test('late HTTP or engine evidence cannot satisfy the format deadline', async () => {
  const { fixtures } = await loadDocumentFormatFixtures();
  const fixture = fixtures[0], documentId = '11111111-1111-4111-8111-111111111111';
  for (const phase of ['http', 'engine']) {
    let clock = 0, engineReads = 0;
    await assert.rejects(verifyDocumentFormatFlow({ fixtures: [fixture], now: () => clock, timeoutMs: 5,
      readCleanEvidence: async probe => {
        engineReads++;
        assert.equal(probe.deadline, 5);
        clock = 6;
        return { individualEngineVerified: true };
      }, request: async (path, options) => {
        assert.ok(options.timeoutMs > 0 && options.timeoutMs <= 5);
        if (options.method === 'POST') {
          if (phase === 'http') clock = 6;
          return { status: 202, body: { documentId, sha256: fixture.sha256 } };
        }
        if (path.startsWith('/documents/')) return { status: 200, body: { scan_status: 'CLEAN', content_sha256: fixture.sha256, revision_id: 'a'.repeat(64) } };
        return { status: 200, body: { results: [{ documentId, revisionId: 'a'.repeat(64), snippet: fixture.expectedText,
          pages: [{ method: fixture.expectedMethod, page: fixture.expectedPage }] }] } };
      } }), /deadline/);
    assert.equal(engineReads, phase === 'engine' ? 1 : 0);
  }
});
