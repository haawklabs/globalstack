import assert from 'node:assert/strict';

export function createExcludedBlobOperations({ request }) {
  const path = source => {
    assert.equal(source.container, 'quarantine');
    assert.match(source.blobName, /^[a-zA-Z0-9_-]{1,80}\/excluded-[a-f0-9-]{36}\.txt$/i);
    return `/quarantine/${source.blobName}`;
  };
  return {
    async writeSource(source) {
      const response = await request(path(source), { method: 'PUT', body: source.bytes,
        headers: { 'content-type': 'text/plain', 'x-ms-blob-type': 'BlockBlob', 'if-none-match': '*' } });
      return { status: response.status, etag: response.headers?.etag };
    },
    async removeSource(source) {
      // Resolve an ambiguous upload response without deleting unrelated bytes.
      const found = await request(path(source), { method: 'GET', captureBodyHash: true, maxResponseBytes: 1024 * 1024 });
      if (found.status === 404) return { status: 404 };
      assert.equal(found.status, 200, 'Excluded source cleanup read failed');
      assert.equal(found.bodySha256, source.payloadSha256, 'Excluded source bytes changed before cleanup');
      assert.ok(typeof found.headers?.etag === 'string' && found.headers.etag.length > 0);
      if (source.etag !== undefined) assert.equal(found.headers.etag, source.etag, 'Excluded source version changed before cleanup');
      const removed = await request(path(source), { method: 'DELETE', headers: { 'if-match': found.headers.etag } });
      return { status: removed.status };
    },
  };
}
