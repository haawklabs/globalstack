import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { emulator, provider } from '../../packages/conformance/src/support/limited-emulator.mjs';
import { storageExchange } from '../../packages/conformance/src/support/storage-http.mjs';

test('an ARM deployed share serves the file lifecycle on the existing storage host', { timeout: 60000 }, async t => {
  const env = await emulator(t, { GLOBALSTACK_STORAGE_ENDPOINT_SUFFIX: 'localhost' });
  const account = 'filerestprocess', version = '2023-01-01';
  const accountPath = provider(`Microsoft.Storage/storageAccounts/${account}`);
  const sharePath = accountPath + '/fileServices/default/shares/content';
  await env.ok('PUT', accountPath, version, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } });
  let state;
  for (let attempt = 0; attempt < 50; attempt++) {
    state = (await env.ok('GET', accountPath, version)).json?.properties?.provisioningState;
    if (state === 'Succeeded') break;
    await sleep(20);
  }
  assert.equal(state, 'Succeeded');
  await env.ok('PUT', sharePath, version, { properties: { shareQuota: 10 } });
  const keys = await env.ok('POST', accountPath + '/listKeys', version);
  const send = (method, path, headers, body) => storageExchange({ account, key: keys.json.keys[0].value,
    origin: `http://127.0.0.1:${env.ports.arm}`, surface: 'file', method, path, headers: {
      ...headers, host: `${account}.file.localhost:${env.ports.arm}`,
    }, body, binary: true });
  const dir = '/content/Directory?restype=directory', file = '/content/Directory/Bytes.bin';
  const bytes = Buffer.from([0, 56, 255, 8, 0, 2]);
  assert.equal((await send('PUT', dir)).status, 201);
  assert.equal((await send('PUT', file, { 'x-ms-type': 'file', 'x-ms-content-length': String(bytes.length) })).status, 201);
  assert.equal((await send('PUT', file + '?comp=range', { 'x-ms-write': 'update', 'x-ms-range': `bytes=0-${bytes.length - 1}` }, bytes)).status, 201);
  assert.match((await send('GET', dir + '&comp=list')).body.toString(), /<Name>Bytes.bin<\/Name>/);
  const download = await send('GET', file);
  assert.equal(download.status, 200);
  assert.deepEqual(download.body, bytes);
  await env.ok('PATCH', sharePath, version, { properties: { metadata: { owner: 'test' } } });
  assert.deepEqual((await send('GET', file)).body, bytes);
  assert.equal((await send('DELETE', file)).status, 202);
  assert.equal((await send('DELETE', dir)).status, 202);
  assert.equal((await send('PUT', file.replace('/Directory', ''), { 'x-ms-type': 'file', 'x-ms-content-length': '0' })).status, 201);
  await env.ok('DELETE', sharePath, version);
  assert.equal((await send('GET', '/content/Bytes.bin')).headers['x-ms-error-code'], 'ShareNotFound');
});
