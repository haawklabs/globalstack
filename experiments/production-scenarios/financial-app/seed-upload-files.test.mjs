import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readSeedUploadFiles } from './seed-upload-files.mjs';

const bytes = Buffer.from('synthetic filing');
const entry = { tenant: 'tenant-alpha', id: 'alpha', file: 'alpha.txt', sha256: createHash('sha256').update(bytes).digest('hex') };
const options = { corpus: new URL('./corpus/', import.meta.url), authorizedTenant: 'tenant-alpha' };
for (const file of ['../outside.txt', '/tmp/outside.txt', 'file:///tmp/outside.txt', '%2e%2e/outside.txt']) {
  test(`upload fixture rejects ${file} before reading or sending any file`, async () => {
    let reads = 0, sends = 0;
    await assert.rejects(async () => {
      const files = await readSeedUploadFiles({ ...options, manifest: { schemaVersion: 1, documents: [entry, { ...entry, file }] },
        read: async () => { reads++; return bytes; } });
      sends += files.length;
    });
    assert.equal(reads, 0);
    assert.equal(sends, 0);
  });
}
test('changed corpus bytes are rejected before the upload loop can start', async () => {
  let sends = 0;
  await assert.rejects(async () => {
    const files = await readSeedUploadFiles({ ...options, manifest: { schemaVersion: 1, documents: [entry] },
      read: async () => Buffer.from('changed') });
    sends += files.length;
  }, /hash mismatch/);
  assert.equal(sends, 0);
});
test('validated filenames remain fixed when the caller mutates its manifest during a read', async () => {
  const mutable = { ...entry };
  const files = await readSeedUploadFiles({ ...options, manifest: { schemaVersion: 1, documents: [mutable] },
    read: async url => { mutable.file = '../outside.txt'; assert.equal(url.pathname.split('/').at(-1), 'alpha.txt'); return bytes; } });
  assert.equal(files[0].file, 'alpha.txt');
  assert.deepEqual(files[0].bytes, bytes);
});
