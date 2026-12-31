import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, request } from 'node:http';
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

test('listing and container properties report the public access level of a container', async t => {
  const account = 'publiclevels', key = Buffer.alloc(64, 37).toString('base64');
  const router = createStorageDataPlaneRouter();
  router.registerStorageAccount({ accountName: account, accountKey: key, allowBlobPublicAccess: true });
  const levels = { 'l-blob': ['Blob', 'blob'], 'l-cont': ['Container', 'container'], 'l-none': ['None'], 'l-odd': [['Container']], 'l-unset': [] };
  for (const [containerName, [publicAccess]] of Object.entries(levels)) router.registerContainer({ accountName: account, containerName, publicAccess });
  const server = createServer(router.blobHandler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const header = (method, path) => new Promise((resolve, reject) => {
    const target = new URL(path, origin);
    const signed = { 'x-ms-date': new Date().toUTCString(), 'x-ms-version': '2023-11-03' };
    const resource = `/${account}${target.pathname}${[...target.searchParams].sort().map(([name, value]) => `\n${name}:${value}`).join('')}`;
    const text = [method, ...Array(11).fill(''), ...Object.entries(signed).map(([name, value]) => `${name}:${value}`), resource].join('\n');
    const authorization = `SharedKey ${account}:${createHmac('sha256', Buffer.from(key, 'base64')).update(text).digest('base64')}`;
    request(target, { method, headers: { ...signed, authorization, host: `${account}.blob.core.windows.net` } }, response => {
      response.resume();
      resolve([response.statusCode, response.headers['x-ms-blob-public-access']]);
    }).on('error', reject).end();
  });
  for (const allowed of [true, false]) {
    // The account setting closes access and leaves the level of the container as it is.
    router.registerStorageAccount({ accountName: account, accountKey: key, allowBlobPublicAccess: allowed });
    const { body } = await storageExchange({ account, key, origin, surface: 'blob', method: 'GET', path: '/?comp=list' });
    const listed = Object.fromEntries([...body.matchAll(/<Name>([^<]+)<\/Name>.*?<\/LeaseState>(.*?)<HasImmutabilityPolicy>/g)].map(match => [match[1], match[2]]));
    assert.deepEqual(listed, Object.fromEntries(Object.entries(levels).map(([name, [, level]]) => [name, level ? `<PublicAccess>${level}</PublicAccess>` : ''])));
    for (const [name, [, level]] of Object.entries(levels)) {
      for (const method of ['GET', 'HEAD']) assert.deepEqual(await header(method, `/${name}?restype=container`), [200, level], name);
      assert.deepEqual(await header('GET', `/${name}?restype=container&comp=metadata`), [200, undefined], name);
    }
  }
});

test('a storage handler without a listener callback reports its failure in one line', async t => {
  const router = createStorageDataPlaneRouter();
  router.account = () => { throw new Error('first\nsecond'); };
  const lines = t.mock.method(process.stderr, 'write', () => true).mock;
  for (const surface of ['blob', 'queue', 'table']) {
    const server = createServer(router[`${surface}Handler`]());
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    const before = lines.callCount();
    const status = await new Promise((resolve, reject) => request({ port: server.address().port, host: '127.0.0.1', path: '/x',
      headers: { host: `direct.${surface}.core.windows.net` } }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject).end());
    assert.equal(status, 500);
    const written = lines.calls.slice(before).map(call => String(call.arguments[0])).join('');
    assert.match(written, /^\[globalstack\] handler failed \{[^\n]+\}\n$/);
    assert.equal(JSON.parse(written.slice(29)).message, 'first\nsecond');
  }
});
