import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

// Harmless signatures exercise the real upload and scanner path. Quarantine
// storage and engine-specific outcomes require separate service observations.
export const detectionFixtures = Object.freeze({
  yara: 'PILOT_DOCUMENT_DETECTION_73261',
  clamav: 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*',
});

export async function verifyDocumentPublicDetection({ request, kind, uploadKey = randomUUID(),
  timeoutMs = 90000, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  assert.ok(Object.hasOwn(detectionFixtures, kind), 'Unknown detection fixture');
  const bytes = Buffer.from(detectionFixtures[kind]);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const upload = await request('/documents', { method: 'POST', body: bytes,
    headers: { 'content-type': 'text/plain', 'x-document-name': `${kind}-test.txt`, 'idempotency-key': uploadKey } });
  assert.equal(upload.status, 202, 'Detection test upload was not accepted');
  assert.equal(upload.body?.sha256, sha256);
  assert.ok(typeof upload.body?.documentId === 'string' && upload.body.documentId.length > 0);
  const path = `/documents/${encodeURIComponent(upload.body.documentId)}`;
  const deadline = now() + timeoutMs;
  for (;;) {
    const metadata = await request(path, { method: 'GET' });
    const query = kind === 'yara' ? 'PILOT DOCUMENT DETECTION' : 'EICAR STANDARD ANTIVIRUS';
    const search = await request(`/search?q=${encodeURIComponent(query)}`, { method: 'GET' });
    assert.equal(metadata.status, 200);
    assert.equal(search.status, 200);
    assert.ok(Array.isArray(search.body?.results), 'Search response lacks results');
    assert.ok(!search.body.results.some(item => item.documentId === upload.body.documentId),
      'Detection test document was exposed through search');
    assert.notEqual(metadata.body?.scan_status, 'CLEAN', 'Detection test document was classified clean');
    if (metadata.body?.scan_status === 'DETECTED' && metadata.body?.content_sha256 === sha256) {
      return { documentId: upload.body.documentId, sha256, uploadStatus: upload.status, scanStatus: 'DETECTED', contentHashMatched: true,
        visibleInObservedSearchResults: false, quarantineVerified: false, individualEngineVerified: false };
    }
    assert.ok(now() < deadline, 'Detection test did not reach matching detected metadata');
    await sleep(500);
  }
}
