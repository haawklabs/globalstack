import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { AzuriteClient } from '../../azure-data-plane/src/azurite-client.mjs';
import { createStorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';
import { tableAuthorization } from './support/storage-http.mjs';

test('queue observation includes multiple messages and validates the requested limit', async () => {
  const router = createStorageDataPlaneRouter();
  const account = { name: 'claimsprobe', key: Buffer.from('synthetic-test-key').toString('base64') };
  router.registerStorageAccount({ accountName: account.name, accountKey: account.key });
  router.registerQueue({ accountName: account.name, queueName: 'claims' });
  const handler = router.queueHandler();
  const server = createServer((req, res) => { req.headers.host = `${account.name}.queue.core.windows.net`; return handler(req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = new AzuriteClient({ account, pathStyle: false, queueEndpoint: `http://127.0.0.1:${server.address().port}` });
  try {
    assert.equal((await client.putQueueMessage('claims', 'first')).status, 201);
    assert.equal((await client.putQueueMessage('claims', 'second')).status, 201);
    const one = await client.peekQueueMessages('claims');
    assert.equal(one.status, 200);
    assert.equal([...one.body.matchAll(/<MessageText>/g)].length, 1);
    const many = await client.peekQueueMessages('claims', { maxMessages: 32 });
    assert.equal(many.status, 200);
    assert.deepEqual([...many.body.matchAll(/<MessageText>(.*?)<\/MessageText>/g)].map(m => Buffer.from(m[1], 'base64').toString()), ['first', 'second']);
    for (const maxMessages of [0, 33, 1.5, '2']) {
      await assert.rejects(client.peekQueueMessages('claims', { maxMessages }), RangeError);
    }
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});

test('table insert rejects an existing key without replacing its value or metadata', async () => {
  const router = createStorageDataPlaneRouter();
  const account = { name: 'tableprobe', key: Buffer.from('synthetic-test-key').toString('base64') };
  router.registerStorageAccount({ accountName: account.name, accountKey: account.key });
  router.registerTable({ accountName: account.name, tableName: 'claims' });
  const handler = router.tableHandler();
  const server = createServer((req, res) => { req.headers.host = `${account.name}.table.core.windows.net`; return handler(req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = new AzuriteClient({ account, pathStyle: false, tableEndpoint: `http://127.0.0.1:${server.address().port}` });
  try {
    const original = { PartitionKey: 'claims', RowKey: 'one', status: 'queued' };
    const inserted = await client.insertTableEntity('claims', original);
    assert.equal(inserted.status, 201);
    for (const status of ['queued', 'overwritten']) {
      const conflict = await client.insertTableEntity('claims', { ...original, status });
      assert.equal(conflict.status, 409);
      assert.equal(JSON.parse(conflict.body)['odata.error'].code, 'EntityAlreadyExists');
      const retained = await client.getTableEntity('claims', 'claims', 'one');
      assert.equal(retained.status, 200);
      assert.deepEqual(JSON.parse(retained.body), JSON.parse(inserted.body));
    }
    assert.equal((await client.insertTableEntity('claims', { ...original, RowKey: 'two' })).status, 201);
    assert.equal((await client.insertTableEntity('claims', { ...original, PartitionKey: 'other' })).status, 201);
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});

test('account registration and conflicting Table creation preserve existing rows', async () => {
  const router = createStorageDataPlaneRouter();
  const accountName = 'tableprobe', accountKey = Buffer.from('synthetic-test-key').toString('base64');
  const account = { accountName, accountKey }, handle = router.tableHandler();
  const call = async (method, url, body) => {
    const date = new Date().toUTCString();
    const req = {
      method, url, headers: { host: `${accountName}.table.core.windows.net`, 'x-ms-date': date, accept: 'application/json;odata=nometadata',
        authorization: tableAuthorization(accountName, accountKey, new URL(url, 'http://localhost'), date) },
      async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body)); },
    };
    let status, json;
    await handle(req, { writeHead(code) { status = code; }, end(bytes) { json = JSON.parse(bytes); } });
    return { status, json };
  };
  router.registerStorageAccount(account);
  const table = { TableName: 'Claims' }, row = { PartitionKey: 'p', RowKey: 'r', Payload: 'original' };
  assert.equal((await call('POST', '/Tables', table)).status, 201);
  assert.equal((await call('POST', '/Claims', row)).status, 201);
  const point = "/Claims(PartitionKey='p',RowKey='r')", original = await call('GET', point);
  assert.equal(original.status, 200);
  assert.equal(original.json.Payload, row.Payload);

  router.registerStorageAccount(account);
  assert.deepEqual(await call('GET', point), original);
  const duplicate = await call('POST', '/Tables', table);
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.json['odata.error'].code, 'TableAlreadyExists');
  assert.deepEqual(await call('GET', point), original);
  const collection = await call('GET', '/Claims');
  assert.equal(collection.status, 200);
  assert.deepEqual(collection.json.value, [original.json]);
});
