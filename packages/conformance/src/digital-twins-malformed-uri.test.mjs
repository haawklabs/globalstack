import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { createDigitalTwinsRouter } from '../../azure-data-plane/src/digital-twins-router.mjs';

test('Digital Twins router returns 400 on malformed percent-encoding', async t => {
  const router = createDigitalTwinsRouter();
  router.registerInstance({ instanceName: 'adtlocal' });
  const server = createServer(router.handler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const call = path => fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=2023-10-31`, {
    headers: { 'x-forwarded-host': 'adtlocal.api.eastus.digitaltwins.azure.net', authorization: 'Bearer local' }, signal: AbortSignal.timeout(5000) });

  const res = await call('/digitaltwins/%E0%A4%A');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'InvalidRequest');
  assert.equal((await call('/digitaltwins/missing')).status, 404);
});
