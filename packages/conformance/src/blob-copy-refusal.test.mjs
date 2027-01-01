import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createStorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';
import { storageExchange } from './support/storage-http.mjs';

test('a write whose content the emulator cannot take is refused and stores nothing', async t => {
  const account = 'copyrefusals', key = Buffer.alloc(64, 7).toString('base64'), router = createStorageDataPlaneRouter();
  router.registerStorageAccount({ accountName: account, accountKey: key });
  const server = createServer(router.blobHandler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const send = (method, path, headers = {}, body = '') => storageExchange({ account, key, origin, surface: 'blob', method, path, headers, body });
  const block = { 'x-ms-blob-type': 'BlockBlob' }, source = { 'x-ms-copy-source': `${origin}/files/source` };
  assert.equal((await send('PUT', '/files?restype=container')).status, 201);
  assert.equal((await send('PUT', '/files/source', block, 'content')).status, 201);
  assert.equal((await send('PUT', '/files/kept', block, 'before')).status, 201);
  const blockId = encodeURIComponent(Buffer.from('0001').toString('base64'));
  assert.equal((await send('PUT', '/files/leased', block, 'before')).status, 201);
  assert.equal((await send('PUT', '/files/leased?comp=lease', { 'x-ms-lease-action': 'acquire', 'x-ms-lease-duration': '-1' })).status, 201);
  for (const [what, path, headers] of [['Copy Blob', '', source], ['Put Blob From URL', '', { ...block, ...source }], ['Put Block From URL', `?comp=block&blockid=${blockId}`, source],
    ['page blob', '', { 'x-ms-blob-type': 'PageBlob', 'x-ms-blob-content-length': '512' }], ['append blob', '', { 'x-ms-blob-type': 'AppendBlob' }]]) {
    for (const name of ['copied', 'kept']) {
      const refused = await send('PUT', `/files/${name}${path}`, headers);
      assert.deepEqual([refused.status, refused.headers['x-ms-error-code']], [501, 'NotImplemented'], `${what} ${name}`);
    }
    for (const [lease, code] of [[{}, 'LeaseIdMissing'], [{ 'x-ms-lease-id': randomUUID() }, 'LeaseIdMismatchWithBlobOperation']]) {
      const refused = await send('PUT', `/files/leased${path}`, { ...headers, ...lease });
      assert.deepEqual([refused.status, refused.headers['x-ms-error-code']], [412, code], what);
    }
    assert.equal((await send('GET', '/files/copied')).status, 404, what);
    assert.equal((await send('GET', '/files/kept')).body, 'before', what);
  }
  const commit = await send('PUT', '/files/copied?comp=blocklist', {}, `<BlockList><Latest>${decodeURIComponent(blockId)}</Latest></BlockList>`);
  assert.deepEqual([commit.status, commit.headers['x-ms-error-code']], [400, 'InvalidBlockList']);
});
