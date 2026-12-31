import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, request } from 'node:http';
import { AppConfigurationRouter } from '../../azure-data-plane/src/app-configuration-router.mjs';

function get(port, host, path) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers: { host, authorization: 'Bearer local-token' } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('App Configuration keeps values across store updates and matches hosts regardless of case', async t => {
  const router = new AppConfigurationRouter();
  router.registerStore({ storeName: 'DemoAppCfg', id: 'store' });
  router.upsertKeyValue({ storeName: 'DemoAppCfg', key: 'color', value: 'blue' });
  router.registerStore({ storeName: 'DemoAppCfg', id: 'store' });
  const server = createServer(router.handler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));

  const port = server.address().port;
  for (const host of ['demoappcfg.azconfig.io', 'DemoAppCfg.azconfig.io', 'demoappcfg.AzConfig.IO', 'DEMOAPPCFG.AZCONFIG.IO:443']) {
    const res = await get(port, host, '/kv/color?api-version=1.0');
    assert.equal(res.status, 200, host);
    assert.equal(res.body.value, 'blue', host);
  }
  const other = await get(port, 'demoappcfg.example.com', '/kv/color?api-version=1.0');
  assert.equal(other.status, 404);
  assert.equal(other.body.name, 'StoreNotFound');
});
