import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { send } from './support/limited-emulator.mjs';
import { createDigitalTwinsRouter } from '../../azure-data-plane/src/digital-twins-router.mjs';

test('Digital Twins router returns 400 on malformed percent-encoding', async t => {
  const router = createDigitalTwinsRouter();
  router.registerInstance({ instanceName: 'adtlocal' });
  const server = createServer(router.handler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const call = path => send(server.address().port, 'GET', path + '?api-version=2023-10-31', {
    host: 'adtlocal.api.eastus.digitaltwins.azure.net', headers: { authorization: 'Bearer globalstack-local-token' },
    signal: AbortSignal.timeout(5000),
  });

  for (const badPath of ['/digitaltwins/%E0%A4%A', '/models/%ZZ']) {
    const res = await call(badPath);
    assert.equal(res.status, 400, badPath);
    assert.equal(res.json.error.code, 'InvalidRequest', badPath);
  }
  assert.equal((await call('/digitaltwins/missing')).status, 404);
});
