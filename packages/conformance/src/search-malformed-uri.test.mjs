import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, request } from 'node:http';
import { SearchRouter } from '../../azure-data-plane/src/search-router.mjs';

function rawGet(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('Search router handles malformed percent-encoding in index and datasource paths without throwing', async t => {
  const router = new SearchRouter();
  router.registerService({ serviceName: 'demosearch', adminKey: 'admin-key' });
  const server = createServer(router.handler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const port = server.address().port;
  const headers = { host: 'demosearch.search.windows.net', 'api-key': 'admin-key' };
  const r1 = await rawGet(port, "/indexes('%E0%A4%A')?api-version=2024-07-01", headers);
  assert.ok(r1.status >= 400 && r1.status < 600, `unexpected status ${r1.status}`);
  const r2 = await rawGet(port, "/datasources('%E0%A4%A')?api-version=2024-07-01", headers);
  assert.ok(r2.status >= 400 && r2.status < 600, `unexpected status ${r2.status}`);
});
