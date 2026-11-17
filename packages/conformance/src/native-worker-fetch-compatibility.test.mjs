import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';

const execute = promisify(execFile);
const worker = new URL('../../azure-data-plane/src/native-functions-worker.mjs', import.meta.url).href;
const storage = new URL('../../azure-data-plane/src/azurite-client.mjs', import.meta.url).href;

for (const warmFetch of [false, true]) {
  test(`native worker import preserves queue POST after built-in fetch ${warmFetch ? 'initialization' : 'has not run'}`, async () => {
    // Separate processes exercise dispatcher initialization in both orders.
    const source = `
      import assert from 'node:assert/strict';
      import { createServer } from 'node:http';
      import { AzuriteClient } from ${JSON.stringify(storage)};
      let posts = 0;
      const server = createServer(async (req, res) => {
        for await (const _chunk of req) {}
        if (req.method === 'POST') posts++;
        res.writeHead(req.method === 'POST' ? 201 : 200); res.end('ok');
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const endpoint = 'http://127.0.0.1:' + server.address().port;
      try {
        if (${warmFetch}) { const response = await fetch(endpoint); await response.text(); }
        const native = await import(${JSON.stringify(worker)});
        assert.equal(typeof native.forwardNativeFunction, 'function');
        const storage = new AzuriteClient({ queueEndpoint: endpoint, pathStyle: false });
        assert.equal((await storage.putQueueMessage('compatibility', 'synthetic queue probe')).status, 201);
        assert.equal(posts, 1);
      } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    `;
    const result = await execute(process.execPath, ['--input-type=module', '--eval', source], { timeout: 10000 });
    assert.equal(result.stderr, '');
  });
}
