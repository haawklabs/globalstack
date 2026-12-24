import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { createStorageProxyServer } from '../../azure-data-plane/src/storage-proxy.mjs';

test('Storage proxy does not throw URIError on malformed percent-encoding in proxied paths', async t => {
  const upstream = createServer((_req, res) => { res.writeHead(400, { 'content-type': 'text/plain' }); res.end('bad'); });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  const proxy = createStorageProxyServer({ service: 'queue', targetEndpoint: `http://127.0.0.1:${upstream.address().port}` });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => proxy.close(resolve)));

  const res = await fetch(`http://127.0.0.1:${proxy.address().port}/devstoreaccount1/%E0%A4%A/messages`);
  assert.equal(res.status, 400);
});
