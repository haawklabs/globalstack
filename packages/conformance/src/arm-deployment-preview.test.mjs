import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';
import { deploymentPreviews } from '../../azure-control-plane/src/deployment-preview.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const subscriptionId = '00000000-0000-0000-0000-000000000000';
const group = 'preview';
const scope = { subscriptionId, resourceGroupName: group, deploymentName: 'check' };
const path = `/subscriptions/${subscriptionId}/resourceGroups/${group}/providers/Microsoft.Resources/deployments/check`;
const nsg = { type: 'Microsoft.Network/networkSecurityGroups', apiVersion: '2023-09-01',
  location: 'westus2', name: 'first', properties: {}, tags: { stage: 'check' } };
const body = (resources, resultFormat) => ({ properties: {
  mode: 'Incremental', template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources }, whatIfSettings: { resultFormat },
} });

function fixture() {
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, group, { location: 'westus2' });
  return store;
}

test('what-if returns a pollable preview without recording a deployment or writing resources', async t => {
  const store = fixture();
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
  for (const version of ['2022-09-01', '2025-04-01']) {
    const url = origin + path + '/whatIf?api-version=' + version;
    async function preview(input) {
      const accepted = await fetch(url, { method: 'POST', headers, body: JSON.stringify(input) });
      assert.equal(accepted.status, 202);
      const location = new URL(accepted.headers.get('location'));
      assert.equal(location.origin, origin);
      const poll = await fetch(location, { headers });
      assert.equal(poll.status, 200);
      return poll.json();
    }
    const caller = await preview(body([{ ...nsg, tags: { owner: '[deployer().objectId]' } }]));
    assert.equal(caller.properties.changes[0].after.tags.owner, localIdentity.objectId);
    const full = await preview(body([nsg, { ...nsg, name: 'skipped', condition: false }], 'FullResourcePayloads'));
    const id = path.split('/providers/')[0] + '/providers/' + nsg.type + '/first';
    assert.equal(full.status, 'Succeeded');
    const { properties, ...fields } = nsg;
    assert.deepEqual(full.properties.changes, [{ resourceId: id, changeType: 'Create', after: { ...fields, id } }]);
    const input = body([{ ...nsg, tags: { key: "[parameters('key')]" } }]);
    input.properties.template.parameters = { key: { type: 'string', defaultValue: "[format('Db!{0}Aa9', newGuid())]" } };
    assert.match((await preview(input)).properties.changes[0].after.tags.key, /^Db![a-f0-9-]{36}Aa9$/);
    const ids = await preview(body([nsg], 'ResourceIdOnly'));
    assert.deepEqual(ids.properties.changes, [{ resourceId: id, changeType: 'Create' }]);
    const failed = await preview(body([{ ...nsg, name: "[parameters('missing')]" }]));
    assert.equal(failed.status, 'Failed');
    assert.equal(failed.error.code, 'InvalidTemplate');
    assert.equal((await fetch(origin + path + '?api-version=' + version, { headers })).status, 404);
    assert.equal(store.resources.size, 0);
  }
});

test('preview results are bound to the caller, deployment and resource group lifetime', () => {
  const store = fixture();
  const previews = deploymentPreviews(store);
  const { id } = previews.start(scope, body([]), 'owner');
  assert.equal(previews.read(scope, id, 'owner').status, 'Succeeded');
  assert.equal(previews.read(scope, id, 'other'), null);
  assert.equal(previews.read({ ...scope, deploymentName: 'other' }, id, 'owner'), null);
  store.deleteResourceGroup(subscriptionId, group);
  store.putResourceGroup(subscriptionId, group, { location: 'westus2' });
  assert.equal(previews.read(scope, id, 'owner'), null);
});

test('unsupported changes and secure parameters cannot yield a successful preview', () => {
  const previews = deploymentPreviews(fixture());
  const secure = body([]);
  secure.properties.template.parameters = { key: { type: 'secureString' } };
  const complete = body([]);
  complete.properties.mode = 'Complete';
  for (const input of [secure, complete, body([{ ...nsg, properties: { securityRules: [] } }]), body([], 'unknown')]) {
    assert.equal(previews.start(scope, input).status, 501);
  }
});
