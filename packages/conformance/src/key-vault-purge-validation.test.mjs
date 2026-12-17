import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const subscription = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${subscription}/resourceGroups/vault-validation`;
const message = 'The property "enablePurgeProtection" cannot be set to false. Enabling the purge protection for a vault is an irreversible action.';

test('vault creation rejects explicit false without persisting it, while omission and true remain valid', async t => {
  const store = new ResourceStore();
  store.putResourceGroup(subscription, 'vault-validation', { location: 'westcentralus' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const request = async (method, id, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${id}?api-version=2023-07-01`, {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  for (const [suffix, setting] of [['invalid-one', false], ['invalid-two', false], ['omitted', undefined], ['enabled', true]]) {
    const id = `${group}/providers/Microsoft.KeyVault/vaults/vault-${suffix}`;
    const properties = { tenantId: subscription, sku: { family: 'A', name: 'standard' }, enableRbacAuthorization: true,
      ...(setting === undefined ? {} : { enablePurgeProtection: setting }) };
    const result = await request('PUT', id, { location: 'westcentralus', properties });
    if (setting === false) {
      assert.equal(result.status, 400); assert.equal(result.body.error.code, 'BadRequest');
      assert.equal(result.body.error.message, message);
      assert.equal((await request('GET', id)).status, 404);
    } else {
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.properties.provisioningState, 'RegisteringDns');
      assert.equal(result.body.properties.enablePurgeProtection, setting);
    }
  }
});
