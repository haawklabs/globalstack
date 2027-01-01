import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createStorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';
import { createDataPlaneContents } from '../../azure-data-plane/src/data-plane-contents.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { signedStorageHeaders } from './support/storage-http.mjs';

const key = Buffer.alloc(64, 19).toString('base64');
const share = { accountName: 'fileone', shareName: 'share', resourceId: '/accounts/fileone/shares/share', properties: { shareQuota: 10 } };
const dir = '/share/Folder?restype=directory', file = '/share/folder/A%26B';
const create = length => ({ 'x-ms-type': 'file', 'x-ms-content-length': String(length) });
const range = (first, last, write = 'update') => ({ 'x-ms-range': `bytes=${first}-${last}`, 'x-ms-write': write });

function fixture(store) {
  const router = createStorageDataPlaneRouter({ store, endpointSuffix: 'localhost' });
  for (const accountName of ['fileone', 'filetwo']) router.registerStorageAccount({ accountName, accountKey: key, resourceId: `/accounts/${accountName}` });
  return { router, send: (...args) => exchange(router, ...args) };
}

async function exchange(router, method, path, headers = {}, body = Buffer.alloc(0), account = 'fileone', signingKey = key) {
  const req = Readable.from(body.length ? [body] : []);
  req.method = method;
  req.url = path;
  req.headers = signedStorageHeaders({ account, key: signingKey, surface: 'file', method,
    url: new URL(path, 'http://localhost'), headers: { ...headers, host: `${account}.file.localhost` }, length: body.length });
  if (headers.authorization !== undefined) req.headers.authorization = headers.authorization;
  const res = { req, writeHead(status, responseHeaders) { Object.assign(this, { status, headers: responseHeaders }); },
    end(payload) { this.body = payload; } };
  await router.suffixHostHandler(req)(req, res);
  return res;
}

test('FileREST authenticates on the storage host and requires a deployed share', async () => {
  const { router, send } = fixture();
  assert.equal((await send('GET', '/share?restype=share')).headers['x-ms-error-code'], 'ShareNotFound');
  router.registerShare(share);
  assert.equal((await send('GET', '/SHARE?restype=share')).headers['x-ms-share-quota'], '10');
  assert.equal((await send('GET', '/share?restype=share', {}, Buffer.alloc(0), 'fileone', Buffer.alloc(64).toString('base64'))).status, 403);
  assert.equal((await send('GET', '/share?restype=share', { authorization: 'Bearer test' })).headers['x-ms-error-code'], 'AuthenticationSchemeNotSupported');
  assert.equal((await send('PUT', file, create(8))).headers['x-ms-error-code'], 'ParentNotFound');
  assert.equal((await send('GET', '/?restype=service&comp=properties')).status, 404);
  assert.equal((await send('PUT', '/share?restype=share')).status, 501);
  assert.equal((await send('PUT', '/share/%2e%2e/share/escape', create(8))).status, 400);
  router.registerStorageAccount({ accountName: 'fileone', accountKey: key, allowSharedKeyAccess: false });
  assert.equal((await send('GET', '/share?restype=share')).headers['x-ms-error-code'], 'KeyBasedAuthenticationNotPermitted');
});

test('FileREST scopes account SAS and honors account network rules', async () => {
  const resources = new Map();
  const { router, send } = fixture({ resources });
  router.now = () => Date.parse('2026-01-01T00:00:00Z');
  router.registerShare(share);
  const sas = (services = 'f', types = 'c', permissions = 'r') => {
    const version = '2023-11-03', end = '2026-01-02T00:00:00Z';
    const fields = ['fileone', permissions, services, types, '', end, '', '', version, '', ''];
    const sig = createHmac('sha256', Buffer.from(key, 'base64')).update(fields.join('\n')).digest('base64');
    return new URLSearchParams({ ss: services, srt: types, sp: permissions, se: end, sv: version, sig });
  };
  const auth = { authorization: '' };
  assert.equal((await send('GET', `/share?restype=share&${sas()}`, auth)).status, 200);
  assert.equal((await send('GET', `/share?restype=share&${sas('b')}`, auth)).headers['x-ms-error-code'], 'AuthorizationServiceMismatch');
  assert.equal((await send('GET', `/share?restype=share&${sas('f', 'o')}`, auth)).headers['x-ms-error-code'], 'AuthorizationResourceTypeMismatch');
  assert.equal((await send('PUT', `${dir}&${sas('f', 'o')}`, auth)).headers['x-ms-error-code'], 'AuthorizationPermissionMismatch');
  const bad = sas();
  bad.set('sig', 'invalid');
  assert.equal((await send('GET', `/share?restype=share&${bad}`, auth)).headers['x-ms-error-code'], 'AuthenticationFailed');
  assert.equal((await send('GET', '/share?restype=share', auth)).status, 401);
  assert.equal((await send('PUT', `${dir}&${sas('f', 'o', 'c')}`, auth)).status, 201);
  const createOnly = `${file}?${sas('f', 'o', 'c')}`;
  assert.equal((await send('PUT', createOnly, { ...auth, ...create(1) })).status, 201);
  assert.equal((await send('PUT', createOnly, { ...auth, ...create(2) })).status, 409);
  assert.equal((await send('HEAD', file)).headers['content-length'], '1');
  assert.equal((await send('GET', `${dir}&comp=list&${sas('f', 'c', 'l')}`, auth)).status, 200);
  resources.set('/accounts/fileone', { id: '/accounts/fileone', name: 'fileone',
    type: 'Microsoft.Storage/storageAccounts', properties: { publicNetworkAccess: 'Disabled' } });
  assert.equal((await send('GET', '/share?restype=share')).headers['x-ms-error-code'], 'AuthorizationFailure');
});

test('sparse files support case insensitive lookup, ranges, listing and deletion', async () => {
  const { router, send } = fixture();
  router.registerShare(share);
  assert.equal((await send('PUT', dir)).status, 201);
  assert.equal((await send('HEAD', '/share/folder?restype=directory')).status, 200);
  assert.equal((await send('PUT', file, create(8))).status, 201);
  assert.equal((await send('PUT', file + '?comp=range', range(0, 1), Buffer.from([255, 1]))).status, 201);
  assert.equal((await send('PUT', file + '?comp=range', range(5, 6), Buffer.from([2, 3]))).status, 201);
  assert.equal((await send('PUT', file + '?comp=range', range(1, 3, 'clear'))).status, 201);
  assert.deepEqual((await send('GET', file.toLowerCase())).body, Buffer.from([255, 0, 0, 0, 0, 2, 3, 0]));
  const part = await send('GET', file, { range: 'bytes=4-6' });
  assert.equal(part.status, 206);
  assert.equal(part.headers['content-range'], 'bytes 4-6/8');
  assert.deepEqual(part.body, Buffer.from([0, 2, 3]));
  assert.equal((await send('PUT', file + '?comp=range', range(7, 8), Buffer.from([1, 2]))).status, 416);
  assert.equal((await send('PUT', '/share/folder/Z?restype=directory')).status, 201);
  const list = '/share/folder?restype=directory&comp=list&maxresults=1';
  const first = await send('GET', list);
  assert.match(first.body.toString(), /<File><Name>A&amp;B<\/Name>/);
  const marker = first.body.toString().match(/<NextMarker>([^<]+)/)[1];
  const second = await send('GET', list + '&marker=' + encodeURIComponent(marker));
  assert.match(second.body.toString(), /<Directory><Name>Z<\/Name>/);
  assert.match(second.body.toString(), /<NextMarker><\/NextMarker>/);
  assert.equal((await send('DELETE', dir)).headers['x-ms-error-code'], 'DirectoryNotEmpty');
  assert.equal((await send('PUT', file, { ...create(2), 'x-ms-copy-source': 'http://localhost/source' })).status, 501);
  assert.equal((await send('HEAD', file)).headers['content-length'], '8');
  assert.equal((await send('PUT', file, create(2))).status, 201);
  assert.deepEqual((await send('GET', file)).body, Buffer.alloc(2));
  assert.equal((await send('DELETE', file)).status, 202);
  assert.equal((await send('DELETE', '/share/folder/Z?restype=directory')).status, 202);
  assert.equal((await send('DELETE', dir)).status, 202);
});

test('file limits bound page allocation across accounts and reclaim cleared pages', async () => {
  const { router, send } = fixture();
  router.limits.fileCommittedBytes = 4096;
  router.registerShare(share);
  router.registerShare({ ...share, accountName: 'filetwo', resourceId: '/accounts/filetwo/shares/share' });
  assert.equal((await send('PUT', '/share/sparse', create(4 * 1024 ** 4))).status, 201);
  assert.equal((await send('PUT', '/share/sparse', create('9007199254740993'))).status, 400);
  assert.equal((await send('GET', '/share/sparse')).status, 413);
  assert.equal((await send('PUT', '/share/sparse?comp=range', range(4095, 4096), Buffer.from([1, 2]))).status, 409);
  assert.equal((await send('PUT', '/share/sparse?comp=range', range(4096, 4096), Buffer.from([2]))).status, 201);
  assert.equal((await send('PUT', '/share/other', create(1), Buffer.alloc(0), 'filetwo')).status, 201);
  const upload = () => send('PUT', '/share/other?comp=range', range(0, 0), Buffer.from([9]), 'filetwo');
  assert.equal((await upload()).status, 409);
  assert.equal((await send('PUT', '/share/sparse?comp=range', range(0, 4 * 1024 ** 4 - 1, 'clear'))).status, 201);
  assert.equal((await upload()).status, 201);
  assert.deepEqual((await send('GET', '/share/sparse', { range: 'bytes=4095-4096' })).body, Buffer.alloc(2));
  assert.equal((await send('PUT', '/share/other?comp=range', range(0, 0), Buffer.alloc(0), 'filetwo')).status, 400);
  assert.equal((await send('GET', '/share/sparse?comp=rangelist')).status, 501);
  const concurrent = await Promise.all(Array.from({ length: 9 }, upload));
  assert.deepEqual(concurrent.map(response => response.status).sort(), [201, 201, 201, 201, 201, 201, 201, 201, 503]);
  assert.equal((await upload()).status, 201);
});

test('share lifecycle and snapshots keep files scoped to the deployed share', async () => {
  const { router, send } = fixture();
  router.registerShare(share);
  router.registerShare({ ...share, accountName: 'filetwo', resourceId: '/accounts/filetwo/shares/share' });
  assert.equal((await send('PUT', dir)).status, 201);
  assert.equal((await send('PUT', file, create(1024 ** 4))).status, 201);
  assert.equal((await send('PUT', file + '?comp=range', range(1024 ** 4 - 1, 1024 ** 4 - 1), Buffer.from([42]))).status, 201);
  router.registerShare({ ...share, properties: { shareQuota: 20 } });
  assert.equal((await send('GET', '/share?restype=share')).headers['x-ms-share-quota'], '20');
  assert.equal((await send('HEAD', file)).headers['content-length'], String(1024 ** 4));
  assert.equal((await send('GET', file, {}, Buffer.alloc(0), 'filetwo')).status, 404);
  const saved = JSON.parse(JSON.stringify(createDataPlaneContents({ storageRouter: router }).export()));
  assert.ok(JSON.stringify(saved).length < 10000);
  router.unregisterShare(share);
  assert.equal((await send('GET', '/share?restype=share')).status, 404);
  router.registerShare(share);
  assert.equal((await send('HEAD', file)).status, 404);
  const warnings = [];
  const restored = fixture();
  restored.router.registerShare(share);
  createDataPlaneContents({ storageRouter: restored.router }, { onWarning: warning => warnings.push(warning) }).import(saved);
  assert.deepEqual(warnings, []);
  assert.deepEqual((await restored.send('GET', file, { 'x-ms-range': `bytes=${1024 ** 4 - 1}-` })).body, Buffer.from([42]));
  const other = fixture();
  other.router.registerShare({ ...share, resourceId: '/different/share' });
  createDataPlaneContents({ storageRouter: other.router }).import(saved);
  assert.equal((await other.send('HEAD', file)).status, 404);
  const pending = restored.send('PUT', file + '?comp=range', range(0, 0), Buffer.from([9]));
  restored.router.unregisterShare(share);
  restored.router.registerShare(share);
  assert.equal((await pending).status, 404);
  assert.equal(restored.router.fileBytes, 0);
  restored.router.unregisterStorageAccount('fileone');
  assert.equal((await restored.send('HEAD', file)).status, 404);
});

test('ARM share changes reach FileREST in the same world', async t => {
  let now = Date.now();
  const store = new ResourceStore({ clock: { now: () => now } });
  const runtime = createEmulatorRuntime({ store });
  t.after(() => runtime.dispose());
  const arm = createReplayTransport({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource });
  const account = 'fileone', group = `/subscriptions/${store.subscriptionId}/resourceGroups/files`;
  const accountPath = `${group}/providers/Microsoft.Storage/storageAccounts/${account}`;
  const sharePath = accountPath + '/fileServices/default/shares/share';
  const api = '?api-version=2023-01-01';
  assert.equal((await arm('PUT', group + '?api-version=2022-09-01', { location: 'eastus' })).status, 201);
  const accountResponse = await arm('PUT', accountPath + api, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } });
  assert.ok(accountResponse.status < 300, JSON.stringify(accountResponse.body));
  const keys = await arm('POST', accountPath + '/listKeys' + api);
  assert.equal(keys.status, 200);
  const signingKey = keys.body.keys[0].value;
  const send = (method, path, headers, body) => exchange(runtime.storageRouter, method, path, headers, body, account, signingKey);
  const make = () => arm('PUT', sharePath + api, { properties: { shareQuota: 10 } });
  assert.ok((await make()).status < 300);
  assert.equal((await send('PUT', '/share/asset', create(1))).status, 201);
  assert.equal((await send('PUT', '/share/asset?comp=range', range(0, 0), Buffer.from([33]))).status, 201);
  assert.equal((await arm('PATCH', sharePath + api, { properties: { metadata: { scope: 'test' } } })).status, 200);
  assert.equal((await send('GET', '/share?restype=share')).headers['x-ms-meta-scope'], 'test');
  assert.deepEqual((await send('GET', '/share/asset')).body, Buffer.from([33]));
  assert.ok((await arm('DELETE', sharePath + api)).status < 300);
  assert.equal((await send('GET', '/share/asset')).headers['x-ms-error-code'], 'ShareNotFound');
  assert.equal((await make()).status, 409);
  now += 31000;
  assert.ok((await make()).status < 300);
  assert.equal((await send('GET', '/share/asset')).headers['x-ms-error-code'], 'ResourceNotFound');
  assert.equal((await send('PUT', '/share/asset', create(1))).status, 201);
  assert.ok((await arm('DELETE', accountPath + api)).status < 300);
  assert.equal((await send('GET', '/share?restype=share')).headers['x-ms-error-code'], 'ResourceNotFound');
});

test('trailing dots distinguish names only when requested and survive a state round trip', async () => {
  const { router, send } = fixture();
  router.registerShare(share);
  const dots = { 'x-ms-allow-trailing-dot': 'true' };
  assert.equal((await send('PUT', '/share/Folder.?restype=directory', dots)).status, 201);
  assert.equal((await send('PUT', '/share/Folder%2e/Report.', { ...dots, ...create(1) })).status, 201);
  assert.equal((await send('PUT', '/share/Folder../?restype=directory')).status, 201);
  assert.equal((await send('PUT', '/share/Folder../Report..', create(2))).status, 201);
  assert.equal((await send('HEAD', '/share/folder./report.', { 'x-ms-allow-trailing-dot': 'false' })).headers['content-length'], '2');
  assert.equal((await send('HEAD', '/share/folder./report.', dots)).headers['content-length'], '1');
  assert.equal((await send('HEAD', '/share/folder./report', dots)).status, 404);
  for (const path of ['/share/%2e%2e/report', '/share/Folder./con.txt', '/share/Folder./A%2FB']) {
    assert.equal((await send('PUT', path, { ...dots, ...create(0) })).status, 400);
  }
  assert.equal((await send('HEAD', '/share/folder/report', { 'x-ms-allow-trailing-dot': 'invalid' })).status, 501);
  const saved = JSON.parse(JSON.stringify(createDataPlaneContents({ storageRouter: router }).export()));
  const restored = fixture();
  restored.router.registerShare(share);
  createDataPlaneContents({ storageRouter: restored.router }).import(saved);
  assert.equal((await restored.send('HEAD', '/share/folder./report.', dots)).headers['content-length'], '1');
});

test('directory lists return requested properties and reject unknown options', async () => {
  const { router, send } = fixture();
  router.registerShare(share);
  const directory = '/share/D?restype=directory', path = '/share/D/file';
  assert.equal((await send('PUT', directory)).status, 201);
  assert.equal((await send('PUT', path, create(3))).status, 201);
  const headers = (await send('HEAD', path)).headers;
  const list = directory + '&comp=list';
  const response = await send('GET', list + '&maxresults=5000&include=timestamps,Etag,Attributes,PermissionKey');
  assert.equal(response.status, 200);
  const xml = response.body.toString();
  assert.match(xml, /<MaxResults>5000<\/MaxResults>/);
  const fields = {
    'Content-Length': '3', CreationTime: headers['x-ms-file-creation-time'],
    LastWriteTime: headers['x-ms-file-last-write-time'], ChangeTime: headers['x-ms-file-change-time'],
    'Last-Modified': headers['last-modified'], Etag: headers.etag.replaceAll('"', '&quot;'), Attributes: 'Archive',
  };
  const properties = xml.match(/<File>.*?<Properties>(.*?)<\/Properties><\/File>/)[1];
  for (const [name, value] of Object.entries(fields)) assert.ok(properties.includes(`<${name}>${value}</${name}>`), name);
  assert.doesNotMatch(xml, /<(LastAccessTime|PermissionKey)>/);
  const attributes = await send('GET', '/share?restype=directory&comp=list&include=Attributes');
  assert.match(attributes.body.toString(), /<Directory><Name>D<\/Name><Properties><Attributes>Directory<\/Attributes><\/Properties><\/Directory>/);
  assert.equal((await send('GET', list + '&include=Etag,unknown')).status, 501);
  assert.equal((await send('GET', list + '&maxresults=0')).status, 400);
});

test('file requests accept CLI headers and upload empty, small and multipart files', async () => {
  const { router, send } = fixture();
  router.registerShare(share);
  const cli = { accept: 'application/xml', 'x-ms-version': '2026-04-06', 'x-ms-allow-trailing-dot': 'true',
    commandname: 'storage directory create', parametersetname: '--share-name --name' };
  const directory = '/share/D?restype=directory';
  assert.equal((await send('PUT', directory, cli)).status, 201);
  assert.equal((await send('GET', directory, cli)).status, 200);
  for (const length of [0, 3, 9000000]) {
    const path = '/share/D/upload', bytes = Buffer.alloc(length);
    assert.equal((await send('PUT', path, { ...cli, ...create(length) })).status, 201);
    if (length > 4194304) {
      assert.equal((await send('PUT', path + '?comp=range', { ...cli, ...range(0, 4194304) },
        bytes.subarray(0, 4194305))).status, 413);
    }
    for (let first = 0; first < length; first += 4194304) {
      const end = Math.min(first + 4194304, length);
      bytes.fill(first / 4194304 + 1, first, end);
      assert.equal((await send('PUT', path + '?comp=range', { ...cli, ...range(first, end - 1),
        'content-type': 'application/octet-stream' }, bytes.subarray(first, end))).status, 201);
    }
    assert.equal((await send('HEAD', path, cli)).headers['content-length'], String(length));
    assert.deepEqual((await send('GET', path, cli)).body, bytes);
    assert.equal((await send('DELETE', path, { ...cli, 'x-ms-unknown': 'true' })).status, 501);
    assert.equal((await send('DELETE', path, cli)).status, 202);
  }
  assert.equal((await send('DELETE', directory, cli)).status, 202);
});

test('reserved file names are allowed as share names', async () => {
  const { router, send } = fixture();
  for (const shareName of ['con', 'aux']) {
    router.registerShare({ ...share, shareName, resourceId: share.resourceId + shareName });
    assert.equal((await send('GET', `/${shareName}?restype=share`)).status, 200);
    assert.equal((await send('PUT', `/${shareName}/report`, create(0))).status, 201);
    assert.equal((await send('PUT', `/${shareName}/${shareName}`, create(0))).status, 400);
  }
});

test('file operations reject a final slash', async () => {
  const { router, send } = fixture();
  router.registerShare(share);
  assert.equal((await send('PUT', '/share/report', create(1))).status, 201);
  for (const method of ['DELETE', 'HEAD', 'GET', 'PUT']) {
    assert.equal((await send(method, '/share/report/', method === 'PUT' ? create(0) : {})).status, 400);
  }
  assert.equal((await send('PUT', '/share/report/?comp=range', range(0, 0), Buffer.from([9]))).status, 400);
  assert.deepEqual((await send('GET', '/share/report')).body, Buffer.alloc(1));
});

test('file creation rejects preserve without replacing the existing file', async () => {
  const { router, send } = fixture();
  router.registerShare(share);
  const path = '/share/report';
  assert.equal((await send('PUT', path, create(2))).status, 201);
  const before = (await send('HEAD', path)).headers;
  for (const time of ['creation', 'last-write', 'change']) {
    const header = { [`x-ms-file-${time}-time`]: 'preserve' };
    assert.equal((await send('PUT', path, { ...create(0), ...header })).status, 501);
  }
  const after = (await send('HEAD', path)).headers;
  assert.equal(after.etag, before.etag);
  assert.equal(after['content-length'], '2');
  assert.equal((await send('PUT', path + '?comp=range', {
    ...range(0, 0), 'x-ms-file-last-write-time': 'preserve',
  }, Buffer.from([8]))).status, 201);
  assert.equal((await send('HEAD', path)).headers['x-ms-file-last-write-time'], before['x-ms-file-last-write-time']);
});

test('file storage has a 256 MiB budget independent of blobs', () => {
  const { router } = fixture();
  assert.equal(router.limits.fileCommittedBytes, 256 * 1024 ** 2);
  assert.equal(router.limits.committedBytes, 1024 ** 3);
});
