import assert from 'node:assert/strict';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { addTemplateVariables, expandDeploymentTemplate, localIdentity } from '../../azure-control-plane/src/server-support.mjs';

// These checks read the emulator's own diagnostics, which Azure bodies leave out by default.
process.env.GLOBALSTACK_ARM_DIAGNOSTICS = 'include';

const subscription = localIdentity.subscriptionId;
const schema = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0' };
const moduleOf = (name, parameters, template, dependsOn = []) => ({ type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name,
  dependsOn: dependsOn.map(item => `[resourceId('Microsoft.Resources/deployments', '${item}')]`),
  properties: { mode: 'Incremental', expressionEvaluationOptions: { scope: 'inner' }, parameters, template: { ...schema, ...template } } });
const moduleOutput = (name, output) => `reference(resourceId('Microsoft.Resources/deployments', '${name}'), '2022-09-01').outputs.${output}.value`;

async function fixture(t, groupName) {
  const arm = createArmServer({ store: new ResourceStore() });
  await new Promise(done => arm.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => arm.close(done)));
  const base = `http://127.0.0.1:${arm.address().port}`, group = `/subscriptions/${subscription}/resourceGroups/${groupName}`;
  const call = async (method, path, body) => { const r = await fetch(`${base}${path}`, { method, body: body && JSON.stringify(body),
    headers: { authorization: `Bearer ${localIdentity.accessToken}`, 'content-type': 'application/json' } }); return { status: r.status, body: await r.json().catch(() => null) }; };
  await call('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' });
  const deploy = (name, template) => call('PUT', `${group}/providers/Microsoft.Resources/deployments/${name}?api-version=2022-09-01`, { properties: { mode: 'Incremental', template } });
  return { call, group, deploy };
}

test('variables resolve in any order, including copy loops that read variables declared after them', () => {
  const variables = template => addTemplateVariables(template, { __subscriptionId: 's', __resourceGroupName: 'g' }).__variables;
  const resolved = variables({ variables: {
    copy: [{ name: 'logs', count: "[length(variables('categories'))]", input: { category: "[variables('categories')[copyIndex('logs')]]", enabled: true } },
      { name: 'doubled', count: "[length(variables('logs'))]", input: "[format('{0}-{0}', variables('logs')[copyIndex('doubled')].category)]" }],
    title: "[format('{0} categories', variables('count'))]",
    count: "[length(variables('categories'))]",
    categories: ['Audit', 'Request'],
  } });
  assert.deepEqual(resolved.logs, [{ category: 'Audit', enabled: true }, { category: 'Request', enabled: true }]);
  assert.deepEqual(resolved.doubled, ['Audit-Audit', 'Request-Request']);
  assert.equal(resolved.title, '2 categories');
  assert.deepEqual(Object.keys(resolved), ['logs', 'doubled', 'title', 'count', 'categories']);
  assert.deepEqual(JSON.parse(JSON.stringify(resolved)).categories, ['Audit', 'Request'], 'resolved variables are plain data');

  assert.throws(() => variables({ variables: { a: "[variables('b')]", b: "[variables('a')]" } }),
    error => error.code === 'InvalidTemplate' && /circular/.test(error.message));
  assert.throws(() => variables({ variables: { copy: [{ name: 'items', count: "[length(variables('size'))]", input: 'x' }], size: 3 } }),
    /ARM length requires an array or string\./, 'a wrong type still fails');
  assert.throws(() => variables({ variables: { unused: "[length(5)]", used: 'x' } }), /ARM length requires an array or string\./, 'unused variables are still evaluated');
});

test('a nested deployment resolves a variable copy loop that reads a later variable', async t => {
  const f = await fixture(t, 'nested-variables');
  const deployed = await f.deploy('nested-variables', { ...schema, resources: [moduleOf('network', { prefix: { value: '10.71' } }, {
    parameters: { prefix: { type: 'string' } },
    variables: {
      copy: [{ name: 'subnets', count: "[length(variables('names'))]",
        input: { name: "[variables('names')[copyIndex('subnets')]]", properties: { addressPrefix: "[format('{0}.{1}.0/24', parameters('prefix'), copyIndex('subnets', 1))]" } } }],
      names: ['app', 'data'],
    },
    resources: [{ type: 'Microsoft.Network/virtualNetworks', apiVersion: '2024-05-01', name: 'vnet-nested-variables', location: '[resourceGroup().location]',
      properties: { addressSpace: { addressPrefixes: ["[format('{0}.0.0/16', parameters('prefix'))]"] }, subnets: "[variables('subnets')]" } }],
  })] });
  assert.equal(deployed.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(deployed.body));
  const vnet = await f.call('GET', `${f.group}/providers/Microsoft.Network/virtualNetworks/vnet-nested-variables?api-version=2024-05-01`);
  assert.deepEqual(vnet.body.properties.subnets.map(subnet => [subnet.name, subnet.properties.addressPrefix]), [['app', '10.71.1.0/24'], ['data', '10.71.2.0/24']]);
});

const roleDefinition = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe';
const identityModule = moduleOf('identity', { name: { value: 'id-late-bound' } }, {
  parameters: { name: { type: 'string' } },
  resources: [{ type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: "[parameters('name')]", location: '[resourceGroup().location]' }],
  outputs: { principalId: { type: 'string', value: "[reference(resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', parameters('name')), '2023-01-31').principalId]" } },
});
const storageModule = moduleOf('storage', { name: { value: 'stlatebound01' } }, {
  parameters: { name: { type: 'string' } },
  resources: [{ type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01', name: "[parameters('name')]", location: '[resourceGroup().location]',
    kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} }],
  outputs: { name: { type: 'string', value: "[parameters('name')]" },
    blob: { type: 'string', value: "[reference(resourceId('Microsoft.Storage/storageAccounts', parameters('name')), '2023-05-01').primaryEndpoints.blob]" } },
});
const grantTemplate = {
  parameters: { storageAccountName: { type: 'string' }, principalId: { type: 'string' }, blobEndpoint: { type: 'string' } },
  variables: { account: "[resourceId('Microsoft.Storage/storageAccounts', parameters('storageAccountName'))]",
    assignment: "[guid(variables('account'), parameters('principalId'), subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '" + roleDefinition + "'))]" },
  resources: [{ type: 'Microsoft.Authorization/roleAssignments', apiVersion: '2022-04-01', name: "[variables('assignment')]",
    scope: "[format('Microsoft.Storage/storageAccounts/{0}', parameters('storageAccountName'))]",
    properties: { principalId: "[parameters('principalId')]", principalType: 'ServicePrincipal',
      roleDefinitionId: "[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '" + roleDefinition + "')]" } }],
  outputs: {
    assignment: { type: 'string', value: "[variables('assignment')]" },
    principalId: { type: 'string', value: "[parameters('principalId')]" },
    connection: { type: 'string', value: "[format('AccountName={0};AccountKey={1};Blob={2}', parameters('storageAccountName'), listKeys(variables('account'), '2023-05-01').keys[0].value, parameters('blobEndpoint'))]" },
  },
};
const grantParameters = {
  storageAccountName: { value: `[${moduleOutput('storage', 'name')}]` },
  blobEndpoint: { value: `[${moduleOutput('storage', 'blob')}]` },
  principalId: `[if(equals(parameters('identityKind'), 'UserAssigned'), createObject('value', ${moduleOutput('identity', 'principalId')}), createObject('value', ''))]`,
};
const lateBoundTemplate = { ...schema,
  parameters: { identityKind: { type: 'string', defaultValue: 'UserAssigned' } },
  // The dependent module is declared first: its dependencies decide the order, not its position.
  resources: [moduleOf('grant', grantParameters, grantTemplate, ['identity', 'storage']), identityModule, storageModule],
  outputs: { assignment: { type: 'string', value: `[${moduleOutput('grant', 'assignment')}]` },
    principalId: { type: 'string', value: `[${moduleOutput('grant', 'principalId')}]` },
    connection: { type: 'string', value: `[${moduleOutput('grant', 'connection')}]` } },
};

test('nested deployment parameters that read deployed resources are resolved after their dependencies', async t => {
  const f = await fixture(t, 'late-bound');
  const deployed = await f.deploy('late-bound', lateBoundTemplate);
  assert.equal(deployed.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(deployed.body));
  const outputs = deployed.body.properties.outputs;
  const identity = await f.call('GET', `${f.group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-late-bound?api-version=2023-01-31`);
  const account = `${f.group}/providers/Microsoft.Storage/storageAccounts/stlatebound01`;
  assert.match(identity.body.properties.principalId, /^[0-9a-f-]{36}$/);
  assert.equal(outputs.principalId.value, identity.body.properties.principalId, 'the module received the principal of the deployed identity');

  const keys = await f.call('POST', `${account}/listKeys?api-version=2023-05-01`);
  const stored = await f.call('GET', `${account}?api-version=2023-05-01`);
  assert.equal(outputs.connection.value, `AccountName=stlatebound01;AccountKey=${keys.body.keys[0].value};Blob=${stored.body.properties.primaryEndpoints.blob}`);

  assert.match(outputs.assignment.value, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const assignment = await f.call('GET', `${account}/providers/Microsoft.Authorization/roleAssignments/${outputs.assignment.value}?api-version=2022-04-01`);
  assert.equal(assignment.status, 200, JSON.stringify(assignment.body));
  assert.equal(assignment.body.properties.principalId, identity.body.properties.principalId);

  const steps = deployed.body.properties.globalstackDeploymentSteps.map(step => step.id.split('/providers/').at(-1).split('/')[0]);
  assert.deepEqual(steps.at(-1), 'Microsoft.Authorization', 'the dependent module ran last');
  const repeated = await f.deploy('late-bound', lateBoundTemplate);
  assert.equal(repeated.body?.properties?.outputs?.assignment?.value, outputs.assignment.value, 'the assignment name is stable across deployments');
});

test('a module with runtime parameters is one deferred operation that keeps its dependencies', () => {
  const expanded = expandDeploymentTemplate({ template: lateBoundTemplate, parameters: {}, subscriptionId: subscription, resourceGroupName: 'g', resourceGroupLocation: 'westus2' });
  // A link marks where a module that is expanded up front starts.
  const steps = ({ operations }) => operations.filter(({ kind }) => kind !== 'link');
  assert.deepEqual(steps(expanded).map(operation => operation.kind === 'resource' ? operation.providerRoute.typePath : operation.kind),
    ['userAssignedIdentities/id-late-bound', 'storageAccounts/stlatebound01', 'deployment']);
  const eager = expandDeploymentTemplate({ template: { ...schema, resources: [identityModule, storageModule] }, parameters: {}, subscriptionId: subscription, resourceGroupName: 'g', resourceGroupLocation: 'westus2' });
  assert.deepEqual(steps(eager).map(({ kind }) => kind), ['resource', 'resource'], 'modules with static parameters are still expanded up front');
});

test('invalid nested deployment templates still fail', async t => {
  const f = await fixture(t, 'late-invalid');
  const failing = (principalId, resources = [identityModule, storageModule]) => f.deploy('late-invalid', { ...lateBoundTemplate, outputs: {},
    resources: [moduleOf('grant', { ...grantParameters, principalId }, grantTemplate, ['identity', 'storage']), ...resources] });

  const number = await failing({ value: 5 });
  assert.equal(number.status, 400);
  assert.equal(number.body.error.code, 'InvalidTemplate');
  assert.match(number.body.error.message, /Template parameter JToken type is not valid. Expected 'String, Uri'. Actual 'Integer'/);

  const notAnEntry = await failing("[createArray('x')]");
  assert.equal(notAnEntry.status, 400);
  assert.equal(notAnEntry.body.error.code, 'InvalidTemplate');
  assert.match(notAnEntry.body.error.message, /nested deployment parameter 'principalId'/);

  const missing = await failing({ value: "[reference(resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', 'id-absent'), '2023-01-31').principalId]" });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'ResourceNotFound');
  const saved = await f.call('GET', `${f.group}/providers/Microsoft.Resources/deployments/late-invalid?api-version=2022-09-01`);
  assert.equal(saved.body.properties.provisioningState, 'Failed');
});
