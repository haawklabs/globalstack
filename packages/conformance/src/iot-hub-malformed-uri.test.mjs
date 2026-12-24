import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, request } from 'node:http';
import { IotHubRouter } from '../../azure-data-plane/src/iot-hub-router.mjs';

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

test('IoT Hub router returns 400 on malformed percent-encoding', async t => {
  const router = new IotHubRouter();
  router.registerHub({ hubName: 'demohub' });
  const server = createServer(router.handler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const res = await rawGet(server.address().port, '/devices/%E0%A4%A?api-version=2021-04-12', {
    host: 'demohub.azure-devices.net', authorization: 'SharedAccessSignature sr=demohub.azure-devices.net&sig=sig&se=9999999999&skn=iothubowner',
  });
  assert.equal(res.status, 400);
  assert.equal(JSON.parse(res.body).ExceptionType, 'InvalidRequest');
});
