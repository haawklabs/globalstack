import assert from 'node:assert/strict';
import test from 'node:test';
import { request } from 'node:http';
import { createQueueStorageServer, createStorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';

function rawGet(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('Storage Queue handler returns 400 InvalidUri on malformed percent-encoding', async t => {
  const router = createStorageDataPlaneRouter();
  router.authorizeToken = async () => ({ ok: true });
  router.registerStorageAccount({ accountName: 'demoacct', accountKey: Buffer.from('0123456789abcdef0123456789abcdef').toString('base64') });
  const server = createQueueStorageServer(router);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const res = await rawGet(server.address().port, '/%E0%A4%A/messages', {
    host: 'demoacct.queue.core.windows.net',
    authorization: 'Bearer local-token',
  });
  assert.equal(res.status, 400);
  assert.match(res.body, /InvalidUri/);
});
