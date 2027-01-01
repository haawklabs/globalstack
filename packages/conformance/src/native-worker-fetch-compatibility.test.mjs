import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';

const execute = promisify(execFile);
const worker = new URL('../../azure-data-plane/src/native-functions-worker.mjs', import.meta.url).href;
const modules = new URL('../../azure-data-plane/src/optional-modules.mjs', import.meta.url).href;
const storage = new URL('../../azure-data-plane/src/azurite-client.mjs', import.meta.url).href;

for (const [preload, warmFetch] of [[false, false], [false, true], [true, false], [true, true]]) {
  test(`native worker import and storage writes with ${preload ? 'preloaded' : 'lazy'} undici and ${warmFetch ? 'warm' : 'cold'} fetch`, async () => {
    const source = `
      import assert from 'node:assert/strict';
      import { createServer } from 'node:http';
      import { AzuriteClient } from ${JSON.stringify(storage)};
      import { loadUndici } from ${JSON.stringify(modules)};
      const writes = [];
      const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        if (req.method !== 'GET') writes.push([req.method, req.url, req.headersDistinct['content-length'], Buffer.concat(chunks)]);
        res.writeHead(req.method === 'GET' ? 200 : 201); res.end('ok');
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const endpoint = 'http://127.0.0.1:' + server.address().port;
      try {
        if (${warmFetch}) { const response = await fetch(endpoint); await response.text(); }
        const storage = new AzuriteClient({ queueEndpoint: endpoint, blobEndpoint: endpoint, pathStyle: false });
        const blob = Buffer.from('café');
        assert.equal((await storage.putBlob('compatibility', 'explicit', blob, 'text/plain', { 'Content-Length': '5' })).status, 201);
        assert.equal((await storage.putBlob('compatibility', 'leading-zero', blob, 'text/plain', { 'Content-Length': '05' })).status, 201);
        const native = await import(${JSON.stringify(worker)});
        assert.equal(typeof native.forwardNativeFunction, 'function');
        assert.equal(typeof loadUndici().fetch, 'function');
        assert.equal((await storage.putQueueMessage('compatibility', 'probe')).status, 201);
        assert.equal((await storage.putBlob('compatibility', 'blob', blob)).status, 201);
        assert.equal((await storage.putBlobRaw('compatibility', 'raw', blob, { 'content-length': '5' })).status, 201);
        assert.equal((await storage.putBlobRaw('compatibility', 'padded', blob, { 'content-length': ' \\t5\\t ' })).status, 201);
        if (${preload}) await assert.rejects(storage.putBlobRaw('compatibility', 'wrong', blob, { 'Content-Length': '4' }), TypeError);
        assert.equal((await storage.putBlob('compatibility', 'empty', Buffer.alloc(0))).status, 201);
        const queue = Buffer.from('<QueueMessage><MessageText>cHJvYmU=</MessageText></QueueMessage>');
        const expected = [
          ['PUT', '/compatibility/explicit', ['5'], blob],
          ['PUT', '/compatibility/leading-zero', ['5'], blob],
          ['POST', '/compatibility/messages', [String(queue.length)], queue],
          ['PUT', '/compatibility/blob', ['5'], blob],
          ['PUT', '/compatibility/raw', ['5'], blob],
          ['PUT', '/compatibility/padded', ['5'], blob],
          ['PUT', '/compatibility/empty', ['0'], Buffer.alloc(0)],
        ];
        if (!${preload}) {
          // This checks Node's dispatcher. Preloading Undici replaces it before the loader runs.
          const response = await fetch(endpoint, { method: 'POST', headers: { 'content-length': '5' }, body: blob });
          assert.equal(response.status, 201);
          await response.text();
          expected.push(['POST', '/', ['5'], blob]);
        }
        assert.deepEqual(writes, expected);
      } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    `;
    const args = preload ? ['--require=undici'] : [];
    const result = await execute(process.execPath, [...args, '--input-type=module', '--eval', source], { timeout: 10000 });
    assert.equal(result.stderr, '');
  });
}
