import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { verifyDocumentPublicDetection } from './document-public-detection.mjs';

function fixture({ status = 'DETECTED', wrongHash = false, visible = false } = {}) {
  let hash;
  return async (path, options) => {
    if (options.method === 'POST') {
      hash = createHash('sha256').update(options.body).digest('hex');
      return { status: 202, body: { documentId: 'detected-file', sha256: hash } };
    }
    if (path.startsWith('/search')) {
      assert.match(new URL(path, 'https://example.test').searchParams.get('q'), /^[A-Z ]+$/);
      return { status: 200, body: { results: visible ? [{ documentId: 'detected-file' }] : [] } };
    }
    return { status: 200, body: { scan_status: status, content_sha256: wrongHash ? 'wrong' : hash } };
  };
}

for (const kind of ['clamav', 'yara']) test(`${kind} detection probe requires matching metadata`, async () => {
  const result = await verifyDocumentPublicDetection({ kind, request: fixture() });
  assert.equal(result.scanStatus, 'DETECTED');
  assert.equal(result.quarantineVerified, false);
  assert.equal(result.individualEngineVerified, false);
});
for (const [name, options, error] of [
  ['pending processing', { status: 'PENDING' }, /matching detected metadata/],
  ['wrong hash', { wrongHash: true }, /matching detected metadata/],
  ['clean classification', { status: 'CLEAN' }, /classified clean/],
  ['search exposure', { visible: true }, /exposed through search/],
]) test(`detection probe rejects ${name}`, async () => {
  await assert.rejects(verifyDocumentPublicDetection({ kind: 'yara', request: fixture(options), timeoutMs: 0 }), error);
});
