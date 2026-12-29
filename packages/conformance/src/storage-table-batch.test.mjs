import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createStorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';
import { storageExchange, storageBatch } from './support/storage-http.mjs';
import { parseTableBatch } from '../../azure-data-plane/src/storage-table-batch.mjs';

const contentType = 'multipart/mixed; boundary=batch_native';
const account = 'atomiccomparison879';
const normalize = value => Array.isArray(value) ? value.map(normalize) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).filter(([name]) => name !== 'Timestamp' && name !== 'odata.etag')
    .map(([name, nested]) => [name, normalize(nested)])) : value;
const statuses = body => [...body.matchAll(/HTTP\/1\.1 (\d{3})/g)].map(match => Number(match[1]));
const errorCode = body => body.match(/"code":"([A-Za-z]+)"/)?.[1];

async function setup(t) {
  const router = createStorageDataPlaneRouter(), key = Buffer.alloc(64, 69).toString('base64');
  router.registerStorageAccount({ accountName: account, accountKey: key });
  const server = createServer(router.tableHandler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const request = input => storageExchange({ account, key, surface: 'table', origin: `http://127.0.0.1:${server.address().port}`, ...input });
  return { router, request, batch: operations => request({ method: 'POST', path: '/$batch', headers: { 'content-type': contentType },
    body: storageBatch(operations).replaceAll('{account}', account) }) };
}

for (const name of ['table-queries-and-batches.json', 'table-batch-transactions.json']) test(`Azure batch and query capture ${name} replays atomic decisions and projected fields`, async t => {
  const { request } = await setup(t);
  const capture = JSON.parse(await readFile(new URL(`../../../fixtures/azure-scenario-captures/${name}`, import.meta.url), 'utf8'));
  for (const azure of capture) {
    const local = await request({ method: azure.method, path: azure.path, ...azure.request,
      body: azure.request.body.replaceAll('<storage-account>', account) });
    assert.equal(local.status, azure.status, azure.phase);
    for (const key of ['x-ms-continuation-nextpartitionkey', 'x-ms-continuation-nextrowkey']) assert.equal(Boolean(local.headers[key]), Boolean(azure.headers[key]), `${azure.phase}: ${key} presence`);
    if (azure.path === '/$batch') {
      assert.deepEqual(statuses(local.body), statuses(azure.body), azure.phase);
      assert.equal(errorCode(local.body), errorCode(azure.body), azure.phase);
      if (errorCode(azure.body)) assert.match(local.body, /"value":"1:/, 'Report the failing operation index');
    } else if (azure.status === 415) assert.match(local.body, /<code>AtomFormatNotSupported<\/code>/);
    else if (azure.status >= 400) assert.equal(errorCode(local.body), errorCode(azure.body), azure.phase);
    else if (azure.body) {
      const expected = normalize(JSON.parse(azure.body.replaceAll('<storage-account>', account)));
      assert.deepEqual(normalize(JSON.parse(local.body)), expected, azure.phase);
    }
  }
});

test('batch updates are conditional and a failing delete rolls back earlier writes', async t => {
  const { request, batch, router } = await setup(t);
  router.registerTable({ accountName: account, tableName: 'OtherEntities' });
  const path = "/OtherEntities(PartitionKey='independent',RowKey='')";
  const initial = await batch([{ path: 'OtherEntities', body: { PartitionKey: 'independent', RowKey: '', Count: 1, Retained: true } }]);
  assert.deepEqual(statuses(initial.body), [204]);
  const get = () => request({ method: 'GET', path, headers: { accept: 'application/json;odata=nometadata' } });
  const before = await get();
  const replace = { method: 'PUT', path: path.slice(1), headers: { 'If-Match': before.headers.etag }, body: { Count: 2 } };
  const failed = await batch([replace, { method: 'DELETE', path: "/OtherEntities(PartitionKey='independent',RowKey='missing')".slice(1), headers: { 'If-Match': '*' } }]);
  assert.deepEqual(statuses(failed.body), [404]);
  const unchanged = await get();
  assert.equal(unchanged.status, before.status);
  assert.equal(unchanged.body, before.body);
  assert.equal(unchanged.headers.etag, before.headers.etag);
  const contenders = await Promise.all(Array.from({ length: 8 }, () => batch([replace])));
  assert.equal(contenders.filter(result => statuses(result.body)[0] === 204).length, 1);
  assert.equal(contenders.filter(result => statuses(result.body)[0] === 412).length, 7);
  assert.equal(JSON.parse((await get()).body).Retained, undefined);
  const merge = await batch([{ method: 'PATCH', path: path.slice(1), body: { Added: 'value' } }]);
  assert.deepEqual(statuses(merge.body), [204]);
  const after = JSON.parse((await get()).body);
  assert.equal(after.Count, 2); assert.equal(after.Added, 'value');
});

test('batch parser bounds operations and rejects foreign URLs and malformed boundaries', () => {
  const source = storageBatch([{ body: { PartitionKey: 'p', RowKey: 'r' } }]).replaceAll('{account}', account);
  assert.equal(parseTableBatch(source, contentType, account).length, 1);
  const native = source.replace('NativePartitions HTTP/1.1', 'NativePartitions?$format=application%2Fjson%3Bodata%3Dminimalmetadata HTTP/1.1').replace('--changeset_native--\r\n', '--changeset_native--\r\n\r\n');
  assert.equal(parseTableBatch(native, contentType, account).length, 1);
  assert.throws(() => parseTableBatch(source.replaceAll(account, 'foreignaccount'), contentType, account));
  assert.throws(() => parseTableBatch(source.slice(0, -20), contentType, account));
  assert.throws(() => parseTableBatch(source, 'multipart/mixed; boundary=wrong', account));
  assert.throws(() => parseTableBatch(storageBatch(Array.from({ length: 101 }, (_, i) => ({ body: { PartitionKey: 'p', RowKey: String(i) } }))).replaceAll('{account}', account), contentType, account));
  assert.throws(() => parseTableBatch('x'.repeat(4 * 1024 ** 2 + 1), contentType, account), /too large/);
});

test('Table pages follow opaque continuations without leaking rows outside the filter', async t => {
  const { router, request, batch } = await setup(t);
  router.registerTable({ accountName: account, tableName: 'Pages' });
  for (const partition of ['allowed', 'foreign']) {
    assert.deepEqual(statuses((await batch(['a', 'b', 'c'].map(row => ({ path: 'Pages',
      body: { PartitionKey: partition, RowKey: row, Value: `${partition}-${row}` } })))).body), [204, 204, 204]);
  }
  const base = new URLSearchParams({ '$filter': "PartitionKey eq 'allowed'", '$select': 'Value,Absent', '$top': '1' });
  const rows = []; let previous;
  for (let page = 0; page < 3; page++) {
    const response = await request({ method: 'GET', path: `/Pages()?${base}`, headers: { accept: 'application/json;odata=nometadata' } });
    assert.equal(response.status, 200);
    rows.push(...JSON.parse(response.body).value);
    const partition = response.headers['x-ms-continuation-nextpartitionkey'], row = response.headers['x-ms-continuation-nextrowkey'];
    if (page < 2) {
      assert.ok(partition && row); assert.notEqual(row, previous); previous = row;
      base.set('NextPartitionKey', partition); base.set('NextRowKey', row);
    } else { assert.equal(partition, undefined); assert.equal(row, undefined); }
  }
  assert.deepEqual(rows, ['a', 'b', 'c'].map(row => ({ Value: `allowed-${row}`, Absent: null })));
  const empty = await request({ method: 'GET', path: '/Pages()?$top=0', headers: { accept: 'application/json;odata=nometadata' } });
  assert.deepEqual(JSON.parse(empty.body).value, []);
  assert.equal(empty.headers['x-ms-continuation-nextpartitionkey'], undefined);
  const malformed = await request({ method: 'GET', path: '/Pages()?NextPartitionKey=invalid', headers: { accept: 'application/json' } });
  assert.equal(malformed.status, 400);
  const target = "/Pages(PartitionKey='allowed',RowKey='a')";
  const patch = await request({ method: 'PATCH', path: target, headers: { accept: 'application/json', 'content-type': 'application/json', 'if-match': '*' }, body: '{"Added":"native-patch"}' });
  assert.equal(patch.status, 204);
  const merged = await request({ method: 'GET', path: target, headers: { accept: 'application/json' } });
  assert.equal(JSON.parse(merged.body).Added, 'native-patch');
  assert.equal(JSON.parse(merged.body).Value, 'allowed-a');
});

test('Table batch errors use a server-selected JSON type and a stable diagnostic', async t => {
  const { request } = await setup(t);
  const result = await request({ method: 'POST', path: '/$batch?$format=application/json%0Ainvalid',
    headers: { 'content-type': contentType }, body: 'invalid batch marker' });
  assert.equal(result.status, 400);
  assert.equal(result.headers['content-type'], 'application/json;odata=nometadata');
  assert.equal(result.headers['x-content-type-options'], 'nosniff');
  assert.equal(JSON.parse(result.body)['odata.error'].code, 'InvalidInput');
  assert.doesNotMatch(result.body, /invalid batch marker/);
});

test('table ACLs round trip signed identifiers and clear empty lists', async t => {
  const { router, request } = await setup(t);
  router.registerTable({ accountName: account, tableName: 'Records' });
  const acl = (method, body, table = 'Records') => request({ method, body, path: `/${table}?comp=acl`,
    headers: { host: `${account}.table.localhost`, 'content-type': 'application/xml', accept: 'application/xml' } });
  const wrap = entries => `<SignedIdentifiers>${entries}</SignedIdentifiers>`;
  const access = '<AccessPolicy><Start>1</Start><Expiry>2</Expiry><Permission>&lt;r&gt;</Permission></AccessPolicy>';
  const entry = (id, extra = access) => `<SignedIdentifier><Id>${id}</Id>${extra}</SignedIdentifier>`;
  const six = wrap(Array.from('123456', id => entry(id)).join(''));
  assert.equal((await acl('PUT', six)).status, 204);
  assert.equal((await acl('GET')).body, six);
  const partial = wrap(entry('a', '') + entry('b', '<AccessPolicy><Permission>r</Permission></AccessPolicy>')
    + entry('c', '<AccessPolicy></AccessPolicy>') + entry('d', '<AccessPolicy><Start></Start></AccessPolicy>'));
  assert.equal((await acl('PUT', partial)).status, 204);
  assert.equal((await acl('GET')).body, partial);
  const references = wrap(entry('&#65;', access.replace('r&gt;', '&#x72;&gt;')) + entry('&amp;#65;') + entry('<![CDATA[<!doctype]]>'));
  assert.equal((await acl('PUT', references)).status, 204);
  assert.equal((await acl('GET')).body, wrap(entry('A') + entry('&amp;#65;') + entry('&lt;!doctype')));
  const policy = wrap(entry('001') + entry('a&amp;b'));
  assert.equal((await acl('PUT', '<?xml version="1.0"?>' + policy)).status, 204);
  assert.equal((await acl('GET')).body, policy);
  assert.deepEqual(router.account(account).tables.get('records').acl,
    ['001', 'a&b'].map(Id => ({ Id, AccessPolicy: { Start: '1', Expiry: '2', Permission: '<r>' } })));
  for (const invalid of [
    '<Wrong/>', '<Wrong/>' + policy, wrap('<Wrong/>'), 'plain text', '<SignedIdentifiers>',
    '<!DOCTYPE SignedIdentifiers [<!ENTITY a "abc">]>' + wrap(entry('&a;')),
    wrap('<SignedIdentifier/>'), wrap(entry('a', '<Wrong/>')),
    Buffer.from(wrap(entry('\xff')), 'latin1'),
    wrap(`<SignedIdentifier>${access}</SignedIdentifier>`), wrap(entry('')),
    wrap(entry('a', access.replace('<Start>', '<Wrong/><Start>'))),
    wrap(entry('a', access.replace('1', '<Nested/>'))),
  ]) {
    const refused = await acl('PUT', invalid);
    assert.equal(refused.status, 400, invalid);
    assert.match(refused.body, /<Error>/);
    assert.equal((await acl('GET')).body, policy);
  }
  router.authorizeToken = () => ({ ok: true });
  for (const method of ['GET', 'PUT']) {
    const req = { method, url: '/Records?comp=acl', headers: { host: `${account}.table.localhost`, authorization: 'Bearer local' } };
    const res = { writeHead(status) { this.status = status; }, end(body) { this.body = String(body); } };
    await router.tableHandler()(req, res);
    assert.equal(res.status, 403);
    assert.match(res.body, /<Error>/);
  }
  router.limits.servicePropertiesBytes = 16;
  assert.equal((await acl('PUT', '<SignedIdentifiers/>')).status, 413);
  assert.equal((await acl('GET')).body, policy);
  router.limits.servicePropertiesBytes = policy.length;
  for (const empty of ['', '<SignedIdentifiers/>', '<SignedIdentifiers xmlns="urn:example"/>']) {
    assert.equal((await acl('PUT', policy)).status, 204);
    const result = await acl('PUT', empty);
    assert.equal(result.status, 204, JSON.stringify(empty) + result.body);
    assert.match((await acl('GET')).body, /<SignedIdentifiers\s*(?:\/>|><\/SignedIdentifiers>)/);
  }
  for (const method of ['GET', 'PUT']) {
    const missing = await acl(method, '', 'Missing');
    assert.equal(missing.status, 404);
    assert.match(missing.body, /<Error><Code>TableNotFound<\/Code>/);
  }
});

for (const replace of ['table', 'account']) test(`table ACL PUT refuses a replaced ${replace} during upload`, async () => {
  const router = createStorageDataPlaneRouter(), table = { accountName: account, tableName: 'Records' };
  const storage = { accountName: account, accountKey: Buffer.alloc(64).toString('base64') };
  router.registerStorageAccount(storage);
  router.registerTable(table);
  const date = new Date().toUTCString(), url = '/Records?comp=acl';
  const signature = createHmac('sha256', Buffer.alloc(64)).update(`${date}\n/${account}${url}`).digest('base64');
  const req = { method: 'PUT', url,
    headers: { host: `${account}.table.localhost`, date, authorization: `SharedKeyLite ${account}:${signature}`, 'content-type': 'application/xml' },
    async *[Symbol.asyncIterator]() {
      if (replace === 'account') {
        router.unregisterStorageAccount(account);
        router.registerStorageAccount(storage);
      } else router.unregisterTable(table);
      router.registerTable(table);
      yield Buffer.from('<SignedIdentifiers/>');
    } };
  const res = { writeHead(status) { this.status = status; }, end() {} };
  await router.tableHandler()(req, res);
  assert.equal(res.status, 404);
  assert.equal(router.account(account).tables.get('records').acl, undefined);
});
