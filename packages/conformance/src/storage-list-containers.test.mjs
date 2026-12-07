import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createStorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';
import { storageExchange } from './support/storage-http.mjs';

test('List Containers returns registered containers with prefix, paging and Shared Key auth', async t => {
  const account = 'listcontainers', key = Buffer.alloc(64, 41).toString('base64');
  const router = createStorageDataPlaneRouter();
  router.registerStorageAccount({ accountName: account, accountKey: key });
  for (const containerName of ['logs', 'data-b', 'data-a']) router.registerContainer({ accountName: account, containerName });
  const server = createServer(router.blobHandler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const list = query => storageExchange({ account, key, origin, surface: 'blob', method: 'GET', path: `/?comp=list${query}` });
  const names = body => [...body.matchAll(/<Name>([^<]+)<\/Name>/g)].map(match => match[1]);

  const all = await list('');
  assert.equal(all.status, 200);
  assert.deepEqual(names(all.body), ['data-a', 'data-b', 'logs']);
  assert.match(all.body, /<NextMarker><\/NextMarker>/);

  const first = await list('&prefix=data&maxresults=1');
  assert.deepEqual(names(first.body), ['data-a']);
  const marker = first.body.match(/<NextMarker>([^<]*)<\/NextMarker>/)[1];
  assert.equal(marker, 'data-b');
  assert.deepEqual(names((await list(`&prefix=data&marker=${marker}`)).body), ['data-b']);

  assert.equal((await list('&maxresults=0')).status, 400);
  const unsigned = await fetch(`${origin}/?comp=list`, { headers: { host: `${account}.blob.core.windows.net` } });
  assert.notEqual(unsigned.status, 200);
});
