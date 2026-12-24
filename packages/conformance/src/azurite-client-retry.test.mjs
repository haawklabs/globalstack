import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { AzuriteClient } from '../../azure-data-plane/src/azurite-client.mjs';

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('a lost queue-write response is exposed without resubmitting the mutation', async t => {
  let committed = 0;
  const endpoint = await listen(t, async (req, _res) => {
    for await (const _chunk of req) { /* Commit only after consuming the request. */ }
    committed++;
    req.socket.destroy();
  });
  const storage = new AzuriteClient({ queueEndpoint: endpoint, pathStyle: false });
  await assert.rejects(storage.putQueueMessage('ambiguity-probe', 'synthetic'));
  assert.equal(committed, 1);
});

test('safe Blob reads retain bounded transport recovery', async t => {
  let attempts = 0;
  const endpoint = await listen(t, (req, res) => {
    attempts++;
    if (attempts < 3) return req.socket.destroy();
    res.writeHead(200); res.end('actual recovered bytes');
  });
  const storage = new AzuriteClient({ blobEndpoint: endpoint, pathStyle: false });
  const response = await storage.getBlob('recovery-probe', 'input.txt');
  assert.equal(response.status, 200);
  assert.equal(response.body, 'actual recovered bytes');
  assert.equal(attempts, 3);
});

test('Table entity addresses double a single quote inside a key', async t => {
  const paths = [];
  const endpoint = await listen(t, (req, res) => { paths.push(`${req.method} ${req.url}`); res.writeHead(204); res.end(); });
  const storage = new AzuriteClient({ tableEndpoint: endpoint, pathStyle: false });
  await storage.getTableEntity('People', "O'Brien", "it's");
  await storage.getTableEntityWithoutAuthorization('People', "O'Brien", 'plain');
  await storage.deleteTableEntity('People', 'plain', "it's");
  await storage.getTableEntity('People', "a'b'c", 'k');
  assert.deepEqual(paths, [
    "GET /People(PartitionKey='O''Brien',RowKey='it''s')",
    "GET /People(PartitionKey='O''Brien',RowKey='plain')",
    "DELETE /People(PartitionKey='plain',RowKey='it''s')",
    "GET /People(PartitionKey='a''b''c',RowKey='k')",
  ]);
});
