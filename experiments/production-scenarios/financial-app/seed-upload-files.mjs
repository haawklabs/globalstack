import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

// Validate all selected names before reading, then verify all bytes before upload.
export async function readSeedUploadFiles({ manifest, corpus, authorizedTenant, read = readFile }) {
  assert.equal(manifest?.schemaVersion, 1);
  assert.ok(Array.isArray(manifest.documents) && manifest.documents.length <= 100);
  assert.match(authorizedTenant, /^tenant-[a-z0-9]+$/);
  const root = new URL(corpus);
  assert.equal(root.protocol, 'file:');
  assert.ok(root.pathname.endsWith('/') && !root.search && !root.hash);
  const entries = manifest.documents.filter(entry => entry.tenant === authorizedTenant).map(entry => {
    assert.match(entry.id, /^[a-z0-9-]{1,128}$/);
    assert.equal(entry.file, `${entry.id}.txt`);
    assert.match(entry.sha256, /^[a-f0-9]{64}$/);
    return Object.freeze({ file: entry.file, sha256: entry.sha256 });
  });
  assert.ok(entries.length > 0, 'No authorized seed documents');
  const files = [];
  let totalBytes = 0;
  for (const entry of entries) {
    const bytes = await read(new URL(entry.file, root));
    assert.ok(Buffer.isBuffer(bytes) && bytes.length <= 65536);
    totalBytes += bytes.length;
    assert.ok(totalBytes <= 1048576);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256, 'Seed upload hash mismatch');
    files.push({ file: entry.file, bytes });
  }
  return files;
}
