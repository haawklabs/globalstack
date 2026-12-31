import assert from 'node:assert/strict';
import test from 'node:test';

const tenantId = '22222222-2222-4222-8222-222222222222', zero = '00000000-0000-0000-0000-000000000000';
// The management API reads the tenant when it is loaded.
process.env.GLOBALSTACK_AZURE_TENANT_ID = tenantId;
const { createArmServer } = await import('../../azure-control-plane/src/server.mjs');
const { localIdentity } = await import('../../azure-control-plane/src/server-support.mjs');
const { policyResourceMaps } = await import('../../azure-control-plane/src/azure-policy.mjs');
const { ResourceStore } = await import('../../core/src/resource-store.mjs');

for (const issueIdentities of [false, true]) test(`managed identities get the configured tenant, and a stored one keeps its own, issued: ${issueIdentities}`, async t => {
  const store = new ResourceStore({ issueIdentities }), server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const group = `/subscriptions/${localIdentity.subscriptionId}/resourceGroups/tenant-rg`;
  const call = async (method, path, version, body, scope = group) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${scope}${path}?api-version=${version}`, { method, body: body && JSON.stringify(body),
      headers: { authorization: `Bearer ${localIdentity.accessToken}`, 'content-type': 'application/json' } });
    const text = await response.text();
    assert.ok(response.ok, text);
    return text ? JSON.parse(text) : null;
  };
  await call('PUT', '', '2022-09-01', { location: 'eastus' });
  const account = '/providers/Microsoft.Storage/storageAccounts/tenantacct01', storage = { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } };
  await call('PUT', account, '2023-05-01', { ...storage, identity: { type: 'SystemAssigned' } });
  assert.equal((await call('GET', account, '2023-05-01')).identity.tenantId, tenantId);
  const { principalId } = (await call('GET', account, '2023-05-01')).identity;
  store.resources.get(`${group}${account}`.toLowerCase()).identity.tenantId = zero;
  for (const body of [storage, { ...storage, identity: { type: 'SystemAssigned' } }]) {
    await call('PUT', account, '2023-05-01', body);
    assert.deepEqual((await call('GET', account, '2023-05-01')).identity, { type: 'SystemAssigned', principalId, tenantId: zero });
  }

  const identity = '/providers/Microsoft.ManagedIdentity/userAssignedIdentities/one', containers = '/providers/Microsoft.ContainerInstance/containerGroups/one';
  await call('PUT', identity, '2023-01-31', { location: 'eastus' });
  const groupBody = (identity, name = 'app') => ({ location: 'eastus', identity, properties: { osType: 'Linux', containers: [{ name, properties: { image: 'example.test/app:1', resources: { requests: { cpu: 0.5, memoryInGB: 0.5 } } } }] } });
  const created = await call('PUT', containers, '2023-05-01', groupBody({ type: 'UserAssigned', userAssignedIdentities: { [group + identity]: {} } }));
  assert.equal(created.identity.tenantId, tenantId);

  const system = containers.replace(/one$/, 'two'), assigned = { type: 'SystemAssigned' };
  const first = await call('PUT', system, '2023-05-01', groupBody(assigned));
  assert.equal(first.identity.tenantId, tenantId);
  store.resources.get(`${group}${system}`.toLowerCase()).identity.tenantId = zero;
  await call('POST', `${system}/stop`, '2023-05-01');
  const again = await call('PUT', system, '2023-05-01', groupBody(assigned, 'renamed'));
  assert.deepEqual(again.identity, { ...first.identity, tenantId: zero });

  const definition = '/providers/Microsoft.Authorization/policyDefinitions/none', assignment = '/providers/Microsoft.Authorization/policyAssignments/none';
  const subscription = group.split('/resourceGroups/')[0];
  await call('PUT', definition, '2023-04-01', { properties: { mode: 'All', policyRule: { if: { field: 'type', equals: 'none' }, then: { effect: 'audit' } } } }, subscription);
  const assign = () => call('PUT', assignment, '2023-04-01', { location: 'eastus', identity: assigned, properties: { policyDefinitionId: subscription + definition } });
  const { identity: issued } = await assign();
  assert.equal(issued.tenantId, tenantId);
  [...policyResourceMaps(store)[2].values()][0].body.identity.tenantId = zero;
  assert.deepEqual((await assign()).identity, { ...issued, tenantId: zero });
});
