import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { unknownStorageProperties } from '../../azure-control-plane/src/storage-property-schema.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

test('storage diagnostics use exact schemas and bound the header size', () => {
  const properties = { enableExtendedGroups: true, minimumTLSVersion: 'TLS1_2' };
  assert.deepEqual(unknownStorageProperties('2023-04-01', properties), [0]);
  assert.deepEqual(unknownStorageProperties('2023-05-01', properties), []);
  assert.deepEqual(unknownStorageProperties('2099-01-01', properties), []);
  assert.equal(unknownStorageProperties('2023-05-01', Object.fromEntries(
    Array.from({ length: 50 }, (_, i) => [String(i), true]))).length, 16);
});

test('unknown fields are advisory and never reflected in response headers', async t => {
  const store = new ResourceStore();
  store.putResourceGroup(store.subscriptionId, 'scope', { location: 'westus2' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const group = 'http://127.0.0.1:' + server.address().port + '/subscriptions/' + store.subscriptionId + '/resourceGroups/scope';
  const url = group + '/providers/Microsoft.Storage/storageAccounts/testfields?api-version=2023-05-01';
  for (const diagnostics of [false, true]) {
    const headers = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
    if (diagnostics) headers['x-globalstack-diagnostics'] = 'include';
    const response = await fetch(url, { method: 'PUT', headers, body: JSON.stringify({
      location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' },
      properties: { minimumTlsVersion: 'TLS1_2', 'privateName\r\n': 'privateValue' },
    }) });
    assert.ok(response.ok, String(response.status));
    assert.equal(response.headers.get('x-globalstack-unknown-property-indexes'), diagnostics ? '1' : null);
    assert.doesNotMatch(JSON.stringify([...response.headers]), /privateName|privateValue/);
    await response.text();
  }
});
