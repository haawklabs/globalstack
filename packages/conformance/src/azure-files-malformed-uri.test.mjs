import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, request } from 'node:http';
import { AzureFilesRouter } from '../../azure-data-plane/src/azure-files-router.mjs';

function rawGet(port, path, headers) {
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

test('Azure Files router returns 400 InvalidResourceName on malformed percent-encoding', async t => {
  const router = new AzureFilesRouter();
  router.registerShare({ accountName: 'demoacct', shareName: 'docs' });
  const server = createServer(router.handler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const res = await rawGet(server.address().port, '/docs/%E0%A4%A', {
    host: 'demoacct.file.core.windows.net', 'x-ms-version': '2024-08-04', authorization: 'SharedKey demoacct:sig',
  });
  assert.equal(res.status, 400);
  assert.match(res.body, /InvalidResourceName/);
});

test('Azure Files router returns 400 InvalidUri for a request target that is not a URL', async t => {
  const router = new AzureFilesRouter();
  router.registerShare({ accountName: 'demoacct', shareName: 'docs' });
  const handler = router.handler();
  // A rejected handler answers 500 here, so a regression fails the assertion and cannot hang the runner.
  const server = createServer((req, res) => Promise.resolve().then(() => handler(req, res)).catch(() => { res.writeHead(500); res.end(); }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));

  const res = await rawGet(server.address().port, '//', {
    host: 'demoacct.file.core.windows.net', 'x-ms-version': '2024-08-04', authorization: 'SharedKey demoacct:sig',
  });
  assert.equal(res.status, 400);
  assert.match(res.body, /InvalidUri/);
});
