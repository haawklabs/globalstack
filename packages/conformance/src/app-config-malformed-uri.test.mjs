import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, request } from 'node:http';
import { AppConfigurationRouter } from '../../azure-data-plane/src/app-configuration-router.mjs';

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

test('App Configuration router returns 400 on malformed percent-encoding in path', async t => {
  const router = new AppConfigurationRouter();
  router.registerStore({ storeName: 'demoappcfg' });
  const server = createServer(router.handler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const port = server.address().port;
  const res = await rawGet(port, '/kv/%E0%A4%A?api-version=1.0', {
    host: 'demoappcfg.azconfig.io', authorization: 'Bearer local-token',
  });
  assert.equal(res.status, 400);
  assert.equal(JSON.parse(res.body).name, 'InvalidRequest');

  const inspect = await rawGet(port, '/_globalstack/app-configuration/stores/%E0%A4%A/kv');
  assert.equal(inspect.status, 400);
  assert.equal(JSON.parse(inspect.body).name, 'InvalidRequest');
});
