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

test('listings reflect container and blob leases without exposing lease IDs', async t => {
  const account = 'listleases', key = Buffer.alloc(64, 33).toString('base64');
  const router = createStorageDataPlaneRouter();
  router.registerStorageAccount({ accountName: account, accountKey: key });
  router.registerContainer({ accountName: account, containerName: 'logs' });
  router.configureBlobService({ accountName: account, isVersioningEnabled: true });
  const server = createServer(router.blobHandler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = (method, path, headers = {}) => storageExchange({ account, key, origin, surface: 'blob', method, path, headers });
  assert.equal((await call('PUT', '/logs/item', { 'x-ms-blob-type': 'BlockBlob' })).status, 201);
  for (const [path, list, duration, label] of [
    ['/logs?restype=container&comp=lease', '/?comp=list', '-1', 'infinite'],
    ['/logs/item?comp=lease', '/logs?restype=container&comp=list', '60', 'fixed'],
  ]) {
    const lease = await call('PUT', path, { 'x-ms-lease-action': 'acquire', 'x-ms-lease-duration': duration });
    assert.equal(lease.status, 201);
    const id = lease.headers['x-ms-lease-id'];
    assert.ok(id);
    for (const query of duration === '60' ? [list, list + '&include=versions'] : [list]) {
      const { body, status } = await call('GET', query);
      assert.equal(status, 200);
      assert.ok(body.includes('<LeaseStatus>locked</LeaseStatus><LeaseState>leased</LeaseState><LeaseDuration>' + label + '</LeaseDuration>'));
      assert.ok(!body.includes(id));
    }
    assert.equal((await call('PUT', path, { 'x-ms-lease-action': 'release', 'x-ms-lease-id': id })).status, 200);
    const released = await call('GET', list);
    assert.match(released.body, /<LeaseStatus>unlocked<\/LeaseStatus><LeaseState>available<\/LeaseState>/);
    assert.doesNotMatch(released.body, /<LeaseDuration>/);
  }
});
