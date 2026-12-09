import assert from 'node:assert/strict';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { expandDeploymentTemplate, localIdentity } from '../../azure-control-plane/src/server-support.mjs';

// These checks read the emulator's own diagnostics, which Azure bodies leave out by default.
process.env.GLOBALSTACK_ARM_DIAGNOSTICS = 'include';

const subscription = localIdentity.subscriptionId;
const schema = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0' };
const moduleOf = (name, parameters, template, dependsOn = []) => ({ type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name, dependsOn,
  properties: { mode: 'Incremental', expressionEvaluationOptions: { scope: 'inner' }, parameters, template: { ...schema, ...template } } });
const deploymentId = name => `resourceId('Microsoft.Resources/deployments', '${name}')`;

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

const identityModule = moduleOf('identity', { name: { value: 'id-symbolic' } }, {
  parameters: { name: { type: 'string' } },
  resources: [{ type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: "[parameters('name')]", location: '[resourceGroup().location]', tags: { owner: 'identity-module' } }],
  outputs: { name: { type: 'string', value: "[parameters('name')]" } },
});
// The module and the account inside it share a symbolic name; each template resolves its own.
const accountModule = moduleOf('account', { name: { value: 'stsymbolic01' }, identityName: { value: "[reference('identity').outputs.name.value]" } }, {
  languageVersion: '2.0',
  parameters: { name: { type: 'string' }, identityName: { type: 'string' } },
  resources: {
    identity: { existing: true, type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: "[parameters('identityName')]" },
    account: { type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01', name: "[parameters('name')]", location: '[resourceGroup().location]',
      sku: { name: 'Standard_LRS' }, kind: 'StorageV2', tags: { principal: "[reference('identity').principalId]" }, dependsOn: ['identity'] },
  },
  outputs: {
    blob: { type: 'string', value: "[reference('account').primaryEndpoints.blob]" },
    location: { type: 'string', value: "[reference('account', '2023-05-01', 'full').location]" },
    key: { type: 'string', value: "[listKeys('account', '2023-05-01').keys[0].value]" },
    principalId: { type: 'string', value: "[reference('identity').principalId]" },
  },
}, ['identity']);
const symbolicTemplate = { ...schema, languageVersion: '2.0',
  resources: { account: accountModule, identity: identityModule },
  outputs: Object.fromEntries(['blob', 'location', 'key', 'principalId'].map(name => [name, { type: 'string', value: `[reference('account').outputs.${name}.value]` }])),
};

test('reference() and listKeys() resolve symbolic names in the template that declares them', async t => {
  const f = await fixture(t, 'symbolic-references');
  const deployed = await f.deploy('symbolic-references', symbolicTemplate);
  assert.equal(deployed.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(deployed.body));
  const outputs = deployed.body.properties.outputs;
  const account = `${f.group}/providers/Microsoft.Storage/storageAccounts/stsymbolic01`;
  const stored = await f.call('GET', `${account}?api-version=2023-05-01`);
  const keys = await f.call('POST', `${account}/listKeys?api-version=2023-05-01`);
  const identity = await f.call('GET', `${f.group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-symbolic?api-version=2023-01-31`);
  assert.equal(outputs.blob.value, stored.body.properties.primaryEndpoints.blob);
  assert.equal(outputs.location.value, 'westus2');
  assert.equal(outputs.key.value, keys.body.keys[0].value);
  assert.match(identity.body.properties.principalId, /^[0-9a-f-]{36}$/);
  assert.equal(outputs.principalId.value, identity.body.properties.principalId);
  assert.equal(stored.body.tags.principal, identity.body.properties.principalId, 'a resource body read the existing resource');

  assert.deepEqual(identity.body.tags, { owner: 'identity-module' }, 'an existing resource is not written');
  assert.deepEqual(deployed.body.properties.globalstackDeploymentSteps.map(step => step.id.split('/').at(-1)), ['id-symbolic', 'stsymbolic01']);
});

test('an existing resource declares a symbol and no operation', () => {
  const expand = resources => expandDeploymentTemplate({ template: { ...schema, languageVersion: '2.0', resources }, parameters: {}, subscriptionId: subscription, resourceGroupName: 'g', resourceGroupLocation: 'westus2' });
  const expanded = expand({
    plan: { existing: true, type: 'Microsoft.Web/serverfarms', apiVersion: '2023-12-01', name: 'plan-elsewhere', resourceGroup: 'shared' },
    vault: { existing: true, type: 'Microsoft.KeyVault/vaults', apiVersion: '2023-07-01', name: 'kv-here' },
    secret: { existing: true, type: 'Microsoft.KeyVault/vaults/secrets', apiVersion: '2023-07-01', name: "[format('{0}/{1}', 'kv-here', 'token')]" },
    identity: { type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: 'id-here', location: 'westus2', dependsOn: ['vault'] },
  });
  assert.deepEqual(expanded.operations.map(operation => operation.providerRoute.typePath), ['userAssignedIdentities/id-here']);
  assert.deepEqual(expanded.evaluationContext.__symbolicResources, {
    plan: `/subscriptions/${subscription}/resourceGroups/shared/providers/Microsoft.Web/serverfarms/plan-elsewhere`,
    vault: `/subscriptions/${subscription}/resourceGroups/g/providers/Microsoft.KeyVault/vaults/kv-here`,
    secret: `/subscriptions/${subscription}/resourceGroups/g/providers/Microsoft.KeyVault/vaults/kv-here/secrets/token`,
    identity: `/subscriptions/${subscription}/resourceGroups/g/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-here`,
  });
});

test('a missing existing resource and an undeclared symbolic name fail the deployment', async t => {
  const f = await fixture(t, 'symbolic-missing');
  const deploy = (resources, value) => f.deploy('symbolic-missing', { ...schema, languageVersion: '2.0', resources, outputs: { value: { type: 'string', value } } });
  const absent = await deploy({ identity: { existing: true, type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: 'id-absent' } }, "[reference('identity').principalId]");
  assert.deepEqual([absent.status, absent.body.error.code], [404, 'ResourceNotFound']);
  assert.match(absent.body.error.message, /userAssignedIdentities\/id-absent' was not found/);
  const undeclared = await deploy({}, "[reference('identity').principalId]");
  assert.deepEqual([undeclared.status, undeclared.body.error.code], [404, 'ResourceNotFound']);
});

const producer = moduleOf('producer', { name: { value: 'stmoduleout01' } }, {
  parameters: { name: { type: 'string' } },
  resources: [{ type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01', name: "[parameters('name')]", location: '[resourceGroup().location]', sku: { name: 'Standard_LRS' }, kind: 'StorageV2' }],
  outputs: {
    endpoints: { type: 'object', value: { blob: "[reference(resourceId('Microsoft.Storage/storageAccounts', parameters('name')), '2023-05-01').primaryEndpoints.blob]", account: { name: "[parameters('name')]" } } },
    names: { type: 'array', value: ["[parameters('name')]", 'second'] },
  },
});
const producerOutput = path => `reference(${deploymentId('producer')}, '2022-09-01').outputs.${path}`;
const consumer = moduleOf('consumer', {
  blob: { value: `[${producerOutput('endpoints.value.blob')}]` },
  account: { value: `[format('account:{0}', ${producerOutput('endpoints.value.account.name')})]` },
  second: { value: `[${producerOutput('names.value[1]')}]` },
}, {
  parameters: { blob: { type: 'string' }, account: { type: 'string' }, second: { type: 'string' } },
  resources: [{ type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: 'id-module-out', location: '[resourceGroup().location]',
    tags: { blob: "[parameters('blob')]", account: "[parameters('account')]", second: "[parameters('second')]" } }],
}, [`[${deploymentId('producer')}]`]);

test('a property path below a module output value is resolved after the module ran', async t => {
  const f = await fixture(t, 'module-output-path');
  const deployed = await f.deploy('module-output-path', { ...schema, resources: [consumer, producer], outputs: {
    first: { type: 'string', value: `[${producerOutput('names.value[0]')}]` },
    state: { type: 'string', value: `[reference(${deploymentId('producer')}, '2022-09-01').provisioningState]` },
  } });
  assert.equal(deployed.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(deployed.body));
  const stored = await f.call('GET', `${f.group}/providers/Microsoft.Storage/storageAccounts/stmoduleout01?api-version=2023-05-01`);
  const identity = await f.call('GET', `${f.group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-module-out?api-version=2023-01-31`);
  assert.deepEqual(identity.body.tags, { blob: stored.body.properties.primaryEndpoints.blob, account: 'account:stmoduleout01', second: 'second' });
  assert.equal(deployed.body.properties.outputs.first.value, 'stmoduleout01');
  assert.equal(deployed.body.properties.outputs.state.value, 'Succeeded');

  const missing = await f.deploy('module-output-missing', { ...schema, resources: [producer], outputs: { value: { type: 'string', value: `[${producerOutput('endpoints.value.queue')}]` } } });
  assert.deepEqual([missing.status, missing.body.error.code], [400, 'InvalidTemplate']);
  const absent = await f.deploy('module-absent', { ...schema, resources: [], outputs: { value: { type: 'string', value: `[reference(${deploymentId('nowhere')}, '2022-09-01').provisioningState]` } } });
  assert.deepEqual([absent.status, absent.body.error.code], [404, 'ResourceNotFound']);
});
