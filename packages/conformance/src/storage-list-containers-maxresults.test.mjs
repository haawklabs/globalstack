import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createStorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';
import { storageExchange } from './support/storage-http.mjs';

test('List Containers rejects a maxresults value that is not written as a whole number', async t => {
  const account = 'listmaxresults', key = Buffer.alloc(64, 37).toString('base64');
  const router = createStorageDataPlaneRouter();
  router.registerStorageAccount({ accountName: account, accountKey: key });
  for (const containerName of ['data-a', 'data-b', 'logs']) router.registerContainer({ accountName: account, containerName });
  const server = createServer(router.blobHandler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const list = value => storageExchange({ account, key, origin, surface: 'blob', method: 'GET', path: `/?comp=list&maxresults=${encodeURIComponent(value)}` });

  for (const value of ['1e0', '0x2', '2.0', ' 2', '2 ', '+2', '-2', '', '0', '5001']) {
    const listed = await list(value);
    assert.equal(listed.status, 400, JSON.stringify(value));
    assert.equal(listed.headers['x-ms-error-code'], 'OutOfRangeQueryParameterValue');
  }
  const two = await list('2');
  assert.equal(two.status, 200);
  assert.equal([...two.body.matchAll(/<Container>/g)].length, 2);
  assert.match(two.body, /<MaxResults>2<\/MaxResults>/);
});
