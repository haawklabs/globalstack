import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Source filing storage. Each filing is a block blob whose metadata records tenant, revision,
// SHA-256 and ACL; the stored bytes are read back and hash-checked before indexing.
export function createFilingStore({ endpoint, container }) {
  assert.match(container, /^[a-z0-9-]{3,63}$/);
  const url = name => new URL(`${container}/${name.split('/').map(encodeURIComponent).join('/')}`, endpoint.url).href;
  const headers = async extra => ({ ...(await endpoint.headers()), 'x-ms-version': '2023-11-03', 'x-ms-date': new Date().toUTCString(), ...extra });
  const raw = async (method, name, { body, extra = {} } = {}) => {
    const { request } = await import(new URL(url(name)).protocol === 'https:' ? 'node:https' : 'node:http');
    return new Promise((resolve, reject) => {
      const req = request(url(name), { method, agent: false, signal: AbortSignal.timeout(30000) }, res => {
        const chunks = []; let size = 0;
        res.on('data', chunk => { size += chunk.length; if (size > 1024 * 1024) res.destroy(new Error('Blob response too large')); else chunks.push(chunk); });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      });
      req.on('error', reject);
      headers({ ...(endpoint.host ? { host: endpoint.host } : {}), ...extra, ...(body ? { 'content-length': body.length } : {}) })
        .then(all => { for (const [key, value] of Object.entries(all)) req.setHeader(key, value); req.end(body); }, reject);
    });
  };
  return {
    async put({ documentId, tenant, revision, acl, bytes }) {
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const put = await raw('PUT', `${tenant}/${documentId}.txt`, { body: bytes, extra: { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'text/plain',
        'x-ms-meta-sha256': sha256, 'x-ms-meta-revision': String(revision), 'x-ms-meta-acl': acl.join(','), 'x-ms-meta-tenant': tenant } });
      assert.equal(put.status, 201, `Filing upload returned ${put.status} ${put.body.toString().slice(0, 200)}`);
      const read = await raw('GET', `${tenant}/${documentId}.txt`);
      assert.equal(read.status, 200, `Filing read-back returned ${read.status}`);
      assert.equal(createHash('sha256').update(read.body).digest('hex'), sha256, 'Stored filing hash differs from the upload');
      assert.equal(read.headers['x-ms-meta-sha256'], sha256, 'Stored filing metadata hash differs');
      return { sha256, versionId: put.headers['x-ms-version-id'] ?? null, etag: put.headers.etag, bytes: read.body };
    },
    async remove({ documentId, tenant }) {
      const removed = await raw('DELETE', `${tenant}/${documentId}.txt`);
      assert.ok([202, 404].includes(removed.status), `Filing delete returned ${removed.status}`);
      return removed.status === 202;
    },
  };
}
