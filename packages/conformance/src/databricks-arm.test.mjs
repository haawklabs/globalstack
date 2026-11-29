import test from 'node:test';
import assert from 'node:assert/strict';
import { capabilityById, capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { armFixture, group, sub, workspaceBody, workspaceId } from './support/databricks-fixture.mjs';

test('Databricks workspaces deploy with a workspace URL, defaulted parameters and a managed resource group', async t => {
  const { arm } = await armFixture(t);
  const created = await arm('PUT', workspaceId, workspaceBody({ tags: { team: 'data' } }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { properties } = created.body;
  assert.equal(created.body.type, 'Microsoft.Databricks/workspaces');
  assert.deepEqual(created.body.sku, { name: 'premium' });
  assert.equal(properties.provisioningState, 'Succeeded');
  assert.match(properties.workspaceId, /^[1-9]\d{15}$/);
  assert.match(properties.workspaceUrl, new RegExp(`^adb-${properties.workspaceId}\\.\\d{1,2}\\.azuredatabricks\\.net$`));
  assert.deepEqual(properties.parameters.enableNoPublicIp, { type: 'Bool', value: true });
  assert.match(properties.parameters.storageAccountName.value, /^dbstorage[a-z0-9]{13}$/);
  assert.equal(properties.publicNetworkAccess, 'Enabled');
  assert.equal(properties.authorizations[0].roleDefinitionId, '8e3af657-a8ff-443c-a75c-2fe8c4bcb635');

  const managed = await arm('GET', `/subscriptions/${sub}/resourceGroups/databricks-rg-lakehouse`, undefined, '2022-09-01');
  assert.equal(managed.status, 200);
  assert.equal(managed.body.managedBy, workspaceId);

  const updated = await arm('PUT', workspaceId, workspaceBody({ sku: { name: 'standard' }, tags: { team: 'platform' } }));
  assert.equal(updated.status, 200);
  assert.equal(updated.body.properties.workspaceUrl, properties.workspaceUrl);
  assert.equal(updated.body.properties.parameters.storageAccountName.value, properties.parameters.storageAccountName.value);
  assert.equal(updated.body.sku.name, 'standard');

  const listed = await arm('GET', `${group}/providers/Microsoft.Databricks/workspaces`);
  assert.deepEqual(listed.body.value.map(item => item.name), ['lakehouse']);
  assert.equal((await arm('DELETE', workspaceId)).status, 200);
  assert.equal((await arm('GET', workspaceId)).status, 404);
  assert.equal((await arm('GET', `/subscriptions/${sub}/resourceGroups/databricks-rg-lakehouse`, undefined, '2022-09-01')).status, 404);
});

test('Databricks workspace parameters keep VNet injection and secure cluster connectivity as records', async t => {
  const { arm } = await armFixture(t);
  const vnet = `${group}/providers/Microsoft.Network/virtualNetworks/spoke`;
  const created = await arm('PUT', workspaceId, workspaceBody({ properties: { parameters: {
    enableNoPublicIp: { value: false }, customVirtualNetworkId: { value: vnet },
    customPublicSubnetName: { value: 'host' }, customPrivateSubnetName: { value: 'container' },
  } } }), '2023-02-01');
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const parameters = created.body.properties.parameters;
  assert.deepEqual(parameters.enableNoPublicIp, { type: 'Bool', value: false });
  assert.deepEqual(parameters.customVirtualNetworkId, { type: 'String', value: vnet });
  assert.equal(parameters.vnetAddressPrefix, undefined);
  assert.equal(parameters.natGatewayName, undefined);

  const moved = await arm('PUT', workspaceId, workspaceBody({ properties: { parameters: {
    customVirtualNetworkId: { value: `${group}/providers/Microsoft.Network/virtualNetworks/other` },
    customPublicSubnetName: { value: 'host' }, customPrivateSubnetName: { value: 'container' },
  } } }));
  assert.equal(moved.status, 400);
  assert.equal(moved.body.error.code, 'InvalidParameter');
});

test('Databricks workspace validation errors use the ARM error envelope', async t => {
  const { arm } = await armFixture(t);
  const cases = [
    [workspaceBody({ sku: undefined }), 400, 'InvalidSku'],
    [workspaceBody({ sku: { name: 'enterprise' } }), 400, 'InvalidSkuName'],
    [{ ...workspaceBody(), location: undefined }, 400, 'LocationRequired'],
    [{ location: 'westeurope', sku: { name: 'premium' }, properties: {} }, 400, 'InvalidParameter'],
    [workspaceBody({ properties: { managedResourceGroupId: group } }), 400, 'InvalidParameter'],
    [workspaceBody({ properties: { managedResourceGroupId: 'databricks-rg' } }), 400, 'InvalidParameter'],
    [workspaceBody({ properties: { parameters: { enableNoPublicIp: true } } }), 400, 'InvalidRequestContent'],
    [workspaceBody({ properties: { parameters: { enableNoPublicIp: { value: 'yes' } } } }), 400, 'InvalidRequestContent'],
    [workspaceBody({ properties: { parameters: { customVirtualNetworkId: { value: `${group}/providers/Microsoft.Network/virtualNetworks/spoke` } } } }), 400, 'InvalidParameter'],
    [workspaceBody({ sku: { name: 'standard' }, properties: { publicNetworkAccess: 'Disabled', requiredNsgRules: 'NoAzureDatabricksRules' } }), 400, 'InvalidParameter'],
    [workspaceBody({ properties: { accessConnector: { id: `${group}/providers/Microsoft.Databricks/accessConnectors/missing`, identityType: 'SystemAssigned' } } }), 400, 'InvalidParameter'],
  ];
  for (const [body, status, code] of cases) {
    const result = await arm('PUT', workspaceId, body);
    assert.equal(result.status, status, JSON.stringify(body));
    assert.equal(result.body.error.code, code, JSON.stringify(result.body));
    assert.equal(typeof result.body.error.message, 'string');
  }
  const badName = await arm('PUT', `${group}/providers/Microsoft.Databricks/workspaces/a`, workspaceBody());
  assert.equal(badName.body.error.code, 'InvalidResourceName');
  assert.equal((await arm('GET', workspaceId)).status, 404);

  assert.equal((await arm('PUT', `/subscriptions/${sub}/resourceGroups/taken`, { location: 'westeurope' }, '2022-09-01')).status, 201);
  const conflict = await arm('PUT', workspaceId, workspaceBody({ properties: { managedResourceGroupId: `/subscriptions/${sub}/resourceGroups/taken` } }));
  assert.equal(conflict.status, 409);

  assert.equal((await arm('PUT', workspaceId, workspaceBody())).status, 201);
  const relocated = await arm('PUT', workspaceId, { ...workspaceBody(), location: 'eastus' });
  assert.equal(relocated.body.error.code, 'InvalidResourceLocation');
  const regroup = await arm('PUT', workspaceId, workspaceBody({ properties: { managedResourceGroupId: `/subscriptions/${sub}/resourceGroups/other` } }));
  assert.equal(regroup.body.error.code, 'InvalidParameter');
  const trial = await arm('PUT', workspaceId, workspaceBody({ sku: { name: 'trial' } }));
  assert.equal(trial.body.error.code, 'InvalidSkuUpdate');
});

test('Databricks access connectors are identity records a workspace can reference', async t => {
  const { arm } = await armFixture(t);
  const connectorId = `${group}/providers/Microsoft.Databricks/accessConnectors/unity`;
  const connector = await arm('PUT', connectorId, { location: 'westeurope', identity: { type: 'SystemAssigned' }, properties: {} });
  assert.equal(connector.status, 201, JSON.stringify(connector.body));
  assert.equal(connector.body.properties.provisioningState, 'Succeeded');
  assert.match(connector.body.identity.principalId, /^[0-9a-f-]{36}$/);
  assert.equal((await arm('PUT', connectorId, { location: 'westeurope', identity: { type: 'Magic' } })).body.error.code, 'InvalidIdentityType');
  assert.equal((await arm('PUT', connectorId, { identity: { type: 'SystemAssigned' } })).body.error.code, 'LocationRequired');

  const created = await arm('PUT', workspaceId, workspaceBody({ properties: { accessConnector: { id: connectorId, identityType: 'SystemAssigned' } } }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.properties.accessConnector.id, connectorId);
  assert.equal((await arm('GET', `${group}/providers/Microsoft.Databricks/accessConnectors`)).body.value.length, 1);
  assert.equal((await arm('DELETE', connectorId)).status, 200);
});

test('Databricks is registered as an extended capability with explicit gaps', () => {
  const capability = capabilityById('databricks');
  assert.equal(capability.tier, null);
  assert.equal(capabilityForResourceType('Microsoft.Databricks/workspaces'), capability);
  assert.equal(capabilityForResourceType('Microsoft.Databricks/accessConnectors'), capability);
  const gaps = capability.knownGaps.join(' ');
  for (const gap of ['Unity Catalog', 'Delta Live Tables', 'SQL warehouses', 'MLflow', 'Photon', 'Scala, R and SQL notebooks', 'sizing']) {
    assert.ok(gaps.includes(gap), gap);
  }
});
