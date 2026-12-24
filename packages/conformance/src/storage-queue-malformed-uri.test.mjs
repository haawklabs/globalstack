import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer as createHttpServer, request } from 'node:http';
import { createBlobStorageServer, createQueueStorageServer, createStorageDataPlaneRouter, createTableStorageServer } from '../../azure-data-plane/src/storage-router.mjs';

function rawGet(port, path, headers = {}) {
  return rawRequest(port, 'GET', path, headers);
}

function rawRequest(port, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, res => {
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

for (const [service, createServer, paths] of [
  ['blob', createBlobStorageServer, ['/%E0%A4%A/item.txt', '/docs/%E0%A4%A']],
  ['table', createTableStorageServer, ['/%E0%A4%A', "/items(PartitionKey='%E0%A4%A',RowKey='1')"]],
]) {
  test(`Storage ${service} handler returns 400 InvalidUri on malformed percent-encoding`, async t => {
    const router = createStorageDataPlaneRouter();
    router.authorizeToken = async () => ({ ok: true });
    router.registerStorageAccount({ accountName: 'demoacct', accountKey: Buffer.from('0123456789abcdef0123456789abcdef').toString('base64') });
    const server = createServer(router);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    for (const path of paths) {
      for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
        const res = await rawRequest(server.address().port, method, path, {
          host: `demoacct.${service}.core.windows.net`,
          authorization: 'Bearer local-token',
        });
        assert.equal(res.status, 400, `${method} ${path}`);
        assert.match(res.body, /InvalidUri/);
      }
    }
  });
}

for (const service of ['blob', 'queue', 'table']) {
  test(`Storage ${service} handler returns 400 InvalidUri for a request target that is not a URL`, async t => {
    const router = createStorageDataPlaneRouter();
    router.registerStorageAccount({ accountName: 'demoacct', accountKey: Buffer.from('0123456789abcdef0123456789abcdef').toString('base64') });
    const handler = router[`${service}Handler`]();
    // A rejected handler answers 500 here, so a regression fails the assertion and cannot hang the runner.
    const server = createHttpServer((req, res) => Promise.resolve().then(() => handler(req, res)).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      const res = await rawRequest(server.address().port, method, '//', { host: `demoacct.${service}.core.windows.net` });
      assert.equal(res.status, 400, method);
      assert.match(res.body, service === 'table' ? /"odata\.error":\{"code":"InvalidUri"/ : /<Code>InvalidUri<\/Code>/);
    }
  });
}
