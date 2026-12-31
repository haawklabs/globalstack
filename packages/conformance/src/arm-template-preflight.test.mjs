import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStateDirectory, restoreVaultRecovery, serializePrivateState } from '../../core/src/state-directory.mjs';
import { Readable } from 'node:stream';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { createDataPlaneContents } from '../../azure-data-plane/src/data-plane-contents.mjs';
import { createArmRequestHandler, createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const subscription = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${subscription}/resourceGroups/preflight-check`;
const accounts = `${group}/providers/Microsoft.Storage/storageAccounts`;
const deployment = name => `${group}/providers/Microsoft.Resources/deployments/${name}?api-version=2025-04-01`;

async function fixture(t) {
  const store = new ResourceStore();
  store.putResourceGroup(subscription, 'preflight-check', { location: 'westus2' });
  const runtime = createEmulatorRuntime({ store });
  const server = createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource, keyVaultRouter: runtime.keyVaultRouter });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  async function request(method, path, body) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  const deploy = (name, template, parameters) => request('PUT', deployment(name), { properties: { mode: 'Incremental', template, ...(parameters ? { parameters } : {}) } });
  const stored = async () => (await request('GET', `${accounts}?api-version=2023-05-01`)).body.value.map(item => item.name).sort();
  return { store, runtime, request, deploy, stored };
}

const account = (name, extra = {}) => ({ type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01', name, location: 'westus2',
  kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {}, ...extra });
const container = (name, extra = {}) => ({ type: 'Microsoft.Storage/storageAccounts/blobServices/containers', apiVersion: '2023-05-01', name, properties: {}, ...extra });
const template = (resources, extra = {}) => ({ $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', ...extra, resources });

async function rejected(t, name, body, parameters, pattern) {
  const { deploy, stored, request } = await fixture(t);
  const result = await deploy(name, body, parameters);
  assert.equal(result.status, 400, JSON.stringify(result.body));
  assert.equal(result.body.error.code, 'InvalidTemplate');
  assert.match(result.body.error.message, pattern);
  assert.deepEqual(result.body.error.details ?? [], [], 'no resource write is reported');
  assert.deepEqual(await stored(), [], 'no resource is written');
  assert.equal((await request('GET', deployment(name))).status, 404);
}

test('a parameter with no value and no default fails the template before anything is written', async t => {
  await rejected(t, 'missing-value', template([
    account("[parameters('storageName')]"),
    container("[format('{0}/default/data', parameters('storageName'))]", { dependsOn: ["[resourceId('Microsoft.Storage/storageAccounts', parameters('storageName'))]"] }),
  ], { parameters: { storageName: { type: 'string' } } }), undefined, /The value for the template parameter 'storageName' .*is not provided/);
});

test('an undeclared parameter fails the template', async t => {
  await rejected(t, 'undeclared-parameter', template([
    account("[parameters('storageName')]"),
    container("[concat(parameters('storageName'), '/default/data')]"),
  ]), undefined, /The template parameter 'storageName' is not found/);
});

test('an undefined variable fails the template', async t => {
  await rejected(t, 'undefined-variable', template([
    account('preflightvar01'),
    container("[format('preflightvar01/default/{0}', variables('containerName'))]", { dependsOn: ["[resourceId('Microsoft.Storage/storageAccounts', 'preflightvar01')]"] }),
  ]), undefined, /The template variable 'containerName' is not found/);
});

test('a missing output variable fails after the account is created', async t => {
  const { deploy, stored, request } = await fixture(t);
  const body = template([account('preflightuse03')], { outputs: { value: { type: 'string', value: "[variables('missing')]" } } });
  const result = await deploy('in-output', body);
  assert.equal(result.status, 201);
  const history = await request('GET', deployment('in-output'));
  assert.equal(history.body.properties.provisioningState, 'Failed');
  assert.equal(history.body.properties.error.code, 'DeploymentOutputEvaluationFailed');
  assert.deepEqual(await stored(), ['preflightuse03']);
});

test('an unresolved resource input fails before writes', async t => {
  for (const [name, body] of Object.entries({
    'in-property': template([account('preflightuse01', { properties: { minimumTlsVersion: "[parameters('tls')]" } })]),
    'in-tags': template([account('preflightuse02', { tags: { owner: "[variables('owner')]" } })]),
    'in-variable': template([account("[variables('name')]")], { variables: { name: "[toLower(parameters('prefix'))]" } }),
    'in-condition': template([account('preflightuse04', { condition: "[parameters('enabled')]" })]),
    'in-nested-string': template([account("[concat('pre', string(parameters('suffix')))]")]),
  })) {
    await t.test(name, async t => rejected(t, name, body, undefined, /The template (parameter|variable) '\w+' is not found/));
  }
});

test('a parameter that is supplied but not declared fails the template', async t => {
  await rejected(t, 'extra-parameter', template([account('preflightextra01')], { parameters: { location: { type: 'string', defaultValue: 'westus2' } } }),
    { location: { value: 'westus2' }, surplus: { value: 'x' } }, /The template parameters 'surplus' in the parameters file are not valid/);
});

test('supplied parameter values are held to the declared type and constraints', async t => {
  const declared = definition => template([account('preflighttype01')], { parameters: { value: definition } });
  for (const [name, definition, value, pattern] of [
    ['type-string', { type: 'string' }, 5, /Template parameter JToken type is not valid. Expected 'String, Uri'. Actual 'Integer'/],
    ['type-int', { type: 'int' }, 'five', /Expected 'Integer'. Actual 'String'/],
    ['type-bool', { type: 'bool' }, 'true', /Expected 'Boolean'. Actual 'String'/],
    ['type-array', { type: 'array' }, {}, /Expected 'Array'. Actual 'Object'/],
    ['type-object', { type: 'object' }, [], /Expected 'Object'. Actual 'Array'/],
    ['allowed', { type: 'string', allowedValues: ['a', 'b'] }, 'c', /parameter 'value'.*allowed values/],
    ['min-length', { type: 'string', minLength: 3 }, 'ab', /parameter 'value'.*minLength/],
    ['max-length', { type: 'array', maxLength: 1 }, [1, 2], /parameter 'value'.*maxLength/],
    ['min-value', { type: 'int', minValue: 2 }, 1, /parameter 'value'.*minValue/],
    ['max-value', { type: 'int', maxValue: 2 }, 3, /parameter 'value'.*maxValue/],
  ]) {
    await t.test(name, async t => rejected(t, name, declared(definition), { value: { value } }, pattern));
  }
});

test('a default value is held to the declared constraints', async t => {
  await rejected(t, 'bad-default', template([account('preflightdef01')], { parameters: { sku: { type: 'string', defaultValue: 'c', allowedValues: ['a', 'b'] } } }),
    undefined, /parameter 'sku'.*allowed values/);
});

test('dependsOn must name a resource of the template', async t => {
  await rejected(t, 'unknown-dependency', template([
    account('preflightdep01', { dependsOn: ["[resourceId('Microsoft.Storage/storageAccounts', 'elsewhere01')]"] }),
  ]), undefined, /The resource '.*Microsoft.Storage\/storageAccounts\/elsewhere01' is not defined in the template/);
  await rejected(t, 'unknown-dependency-name', template([account('preflightdep02', { dependsOn: ['elsewhere02'] })]), undefined, /The resource 'elsewhere02' is not defined in the template/);
});

test('dependsOn accepts every documented way to name a resource of the template', async t => {
  const { deploy } = await fixture(t);
  const result = await deploy('dependencies', template([
    container('preflightok01/default/by-id', { dependsOn: ["[resourceId('Microsoft.Storage/storageAccounts', 'preflightok01')]"] }),
    container('preflightok01/default/by-name', { dependsOn: ['preflightok01'] }),
    container('preflightok01/default/by-type', { dependsOn: ['Microsoft.Storage/storageAccounts/preflightok01'] }),
    container('preflightok01/default/by-loop', { dependsOn: ['accounts', 'skipped'] }),
    account('preflightok01'),
    account("[format('preflightloop{0}', copyIndex())]", { copy: { name: 'accounts', count: 2 } }),
    account('preflightskip01', { condition: false }),
    { ...account('preflightskip02'), condition: "[equals(1, 2)]", name: 'skipped' },
  ]));
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.equal(result.body.properties.provisioningState, 'Succeeded', JSON.stringify(result.body));
});

test('an invalid storage account kind is rejected in a template as on a direct write', async t => {
  const { deploy, stored, request } = await fixture(t);
  const direct = await request('PUT', `${accounts}/preflightkind01?api-version=2023-05-01`, { location: 'westus2', kind: 'StorageV3', sku: { name: 'Standard_LRS' }, properties: {} });
  assert.equal(direct.status, 400, JSON.stringify(direct.body));
  const result = await deploy('bad-kind', template([account('preflightkind02', { kind: 'StorageV3' }), account('preflightkind03')]));
  assert.equal(result.status, 400, JSON.stringify(result.body));
  assert.equal(result.body.error.code, 'InvalidTemplateDeployment');
  assert.deepEqual(result.body.error.details.map(item => item.code), [direct.body.error.code]);
  assert.equal(result.body.error.details[0].message, direct.body.error.message);
  assert.deepEqual(await stored(), []);
  const badSku = await deploy('bad-sku', template([account('preflightkind04'), account('preflightkind05', { sku: { name: 'Standard_XYZ' } })]));
  assert.deepEqual([badSku.status, badSku.body.error.code, badSku.body.error.details[0].code], [400, 'InvalidTemplateDeployment', 'InvalidAccountType']);
  assert.deepEqual(await stored(), []);
});

test('a structural error in a later resource leaves earlier resources unwritten', async t => {
  await rejected(t, 'segment-mismatch', template([
    account('preflightseg01'),
    container('preflightseg01/data', { dependsOn: ["[resourceId('Microsoft.Storage/storageAccounts', 'preflightseg01')]"] }),
  ]), undefined, /segment/i);
});

test('a resource that fails at run time still leaves earlier resources in place', async t => {
  const { deploy, stored, request } = await fixture(t);
  await deploy('runtime-failure', template([
    account('preflightrun01'),
    container('absentaccount01/default/data', { dependsOn: ["[resourceId('Microsoft.Storage/storageAccounts', 'preflightrun01')]"] }),
  ]));
  const result = await request('GET', deployment('runtime-failure'));
  assert.equal(result.body.properties.provisioningState, 'Failed', JSON.stringify(result.body));
  assert.equal(result.body.properties.error.code, 'DeploymentFailed');
  assert.deepEqual(await stored(), ['preflightrun01']);
});

test('no template value is ever stored as the text undefined', async t => {
  const { deploy, stored } = await fixture(t);
  const cases = [
    template([account("[concat('pre', parameters('a'))]")]),
    template([account("[format('{0}', variables('a'))]")]),
    template([account("[toLower(parameters('a'))]")]),
    template([account("[string(variables('a'))]")]),
    template([account("[if(true(), parameters('a'), 'x')]")]),
    template([account("[coalesce(parameters('a'), 'undefined')]")]),
    template([account('[null()]')]),
    template([account("[createObject('a', 1).b]")]),
  ];
  for (const [index, body] of cases.entries()) {
    const result = await deploy(`undefined-${index}`, body);
    assert.equal(result.status, 400, JSON.stringify(result.body));
    assert.equal(result.body.error.code, 'InvalidTemplate');
  }
  assert.deepEqual(await stored(), []);
});

const nested = (name, scope, inner, parameters = {}) => ({ type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name,
  properties: { mode: 'Incremental', expressionEvaluationOptions: { scope }, parameters, template: inner } });

test('an inner-scope nested template does not read the parameters or variables of its parent', async t => {
  const parent = { parameters: { accountName: { type: 'string', defaultValue: 'preflightinner01' } }, variables: { accountName: 'preflightinner02' } };
  await rejected(t, 'inner-parameter', template([nested('module', 'inner', template([account("[parameters('accountName')]")]))], parent),
    undefined, /The template parameter 'accountName' is not found/);
  await rejected(t, 'inner-variable', template([nested('module', 'inner', template([account("[variables('accountName')]")]))], parent),
    undefined, /The template variable 'accountName' is not found/);
  await rejected(t, 'inner-missing', template([account('preflightinner03'),
    nested('module', 'inner', template([account("[parameters('accountName')]")], { parameters: { accountName: { type: 'string' } } }))], parent),
    undefined, /The value for the template parameter 'accountName' .*is not provided/);
});

test('an outer-scope nested template reads the parameters and variables of its parent', async t => {
  const { deploy, stored } = await fixture(t);
  const result = await deploy('outer', template([
    nested('by-parameter', 'outer', template([account("[parameters('first')]")])),
    nested('by-variable', 'outer', template([account("[variables('second')]")])),
  ], { parameters: { first: { type: 'string', defaultValue: 'preflightouter01' } }, variables: { second: 'preflightouter02' } }));
  assert.equal(result.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(result.body));
  assert.deepEqual(await stored(), ['preflightouter01', 'preflightouter02']);
});

test('a nullable parameter without a value is null, and a Key Vault reference is an explicit gap', async t => {
  const { deploy, stored } = await fixture(t);
  const optional = await deploy('nullable', template([account("[coalesce(parameters('name'), 'preflightnull01')]")], { parameters: { name: { type: 'string', nullable: true } } }));
  assert.equal(optional.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(optional.body));
  const vaultValue = await deploy('vault-reference', template([account("[parameters('name')]")], { parameters: { name: { type: 'securestring' } } }),
    { name: { reference: { keyVault: { id: `${group}/providers/Microsoft.KeyVault/vaults/unused` }, secretName: 'unused' } } });
  assert.deepEqual([vaultValue.status, vaultValue.body.error.code], [501, 'GlobalStackTemplateParameterNotImplemented']);
  assert.deepEqual(await stored(), ['preflightnull01']);
});

test('every known storage account kind is accepted in any case', async t => {
  const { request } = await fixture(t);
  for (const [index, kind] of ['Storage', 'StorageV2', 'BlobStorage', 'BlockBlobStorage', 'FileStorage', 'storagev2'].entries()) {
    const written = await request('PUT', `${accounts}/preflightkinds0${index}?api-version=2023-05-01`, { location: 'westus2', kind, sku: { name: 'Standard_LRS' }, properties: {} });
    assert.ok([200, 201, 202].includes(written.status), `${kind} ${JSON.stringify(written.body)}`);
  }
});

test('a null parameter value is the same as no value', async t => {
  const { deploy, stored } = await fixture(t);
  const withDefault = template([account("[parameters('name')]")], { parameters: { name: { type: 'string', defaultValue: 'preflightnullv01' } } });
  const top = await deploy('null-default', withDefault, { name: { value: null } });
  assert.equal(top.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(top.body));
  assert.equal(top.body.properties.parameters.name.value, 'preflightnullv01');
  const inner = await deploy('null-inner', template([nested('module', 'inner',
    template([account("[parameters('name')]")], { parameters: { name: { type: 'string', defaultValue: 'preflightnullv02' } } }), { name: { value: '[null()]' } })]));
  assert.equal(inner.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(inner.body));
  const optional = await deploy('null-nullable', template([account("[coalesce(parameters('name'), 'preflightnullv03')]")], { parameters: { name: { type: 'string', nullable: true } } }), { name: { value: null } });
  assert.equal(optional.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(optional.body));
  assert.deepEqual(await stored(), ['preflightnullv01', 'preflightnullv02', 'preflightnullv03']);
  const required = await deploy('null-required', template([account("[parameters('name')]")], { parameters: { name: { type: 'string' } } }), { name: { value: null } });
  assert.deepEqual([required.status, required.body.error.code], [400, 'InvalidTemplate']);
  assert.match(required.body.error.message, /The value for the template parameter 'name' .*is not provided/);
});

test('supplied parameter names match declared names without regard to case', async t => {
  const { deploy, stored } = await fixture(t);
  const body = template([account("[parameters('MyName')]")], { parameters: { MyName: { type: 'string', maxLength: 24 } } });
  const result = await deploy('name-case', body, { myname: { value: 'preflightcase01' } });
  assert.equal(result.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(result.body));
  assert.deepEqual(result.body.properties.parameters, { MyName: { type: 'String', value: 'preflightcase01' } });
  assert.deepEqual(await stored(), ['preflightcase01']);
  const constrained = await deploy('name-case-checked', body, { MYNAME: { value: 'x'.repeat(25) } });
  assert.deepEqual([constrained.status, constrained.body.error.code], [400, 'InvalidTemplate']);
  const unknown = await deploy('name-case-unknown', body, { myname: { value: 'preflightcase02' }, other: { value: 'x' } });
  assert.match(unknown.body.error.message, /The template parameters 'other' in the parameters file are not valid/);
});

test('a Key Vault parameter reference is read from the local vault, and is a gap when the vault or secret is absent', async t => {
  const { deploy, request, runtime, stored } = await fixture(t);
  const vaultId = `${group}/providers/Microsoft.KeyVault/vaults/preflight-vault`;
  const created = await request('PUT', `${vaultId}?api-version=2023-07-01`, { location: 'westus2',
    properties: { tenantId: subscription, sku: { family: 'A', name: 'standard' }, accessPolicies: [], enabledForTemplateDeployment: true } });
  assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
  runtime.keyVaultRouter.setSecret({ vaultName: 'preflight-vault', secretName: 'account-name', value: 'preflightkvold01' });
  const firstVersion = runtime.keyVaultRouter.vaults.get('preflight-vault').secrets.get('account-name').version;
  runtime.keyVaultRouter.setSecret({ vaultName: 'preflight-vault', secretName: 'account-name', value: 'preflightkvnew01' });
  const body = template([account("[parameters('name')]")], { parameters: { name: { type: 'securestring' } } });
  const reference = extra => ({ name: { reference: { keyVault: { id: vaultId }, secretName: 'account-name', ...extra } } });

  const latest = await deploy('vault-latest', body, reference());
  assert.equal(latest.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(latest.body));
  assert.deepEqual(latest.body.properties.parameters.name, { type: 'Securestring', reference: reference().name.reference }, 'the secret is not echoed');
  const versioned = await deploy('vault-version', body, reference({ secretVersion: firstVersion }));
  assert.equal(versioned.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(versioned.body));
  const plain = await deploy('vault-plain', template([account('preflightkvplain01', { tags: { secret: "[parameters('name')]" } })], { parameters: { name: { type: 'string' } } }), reference());
  assert.deepEqual(plain.body.properties.parameters.name, { type: 'String', reference: reference().name.reference });
  const module = await deploy('vault-nested', template([nested('module', 'inner',
    template([account("[concat(parameters('name'), 'n')]")], { parameters: { name: { type: 'securestring' } } }), reference())]));
  assert.equal(module.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(module.body));
  assert.deepEqual(await stored(), ['preflightkvnew01', 'preflightkvnew01n', 'preflightkvold01', 'preflightkvplain01']);

  for (const [name, parameters] of Object.entries({
    'absent-secret': { name: { reference: { keyVault: { id: vaultId }, secretName: 'absent' } } },
    'absent-version': reference({ secretVersion: 'f'.repeat(32) }),
    'absent-vault': { name: { reference: { keyVault: { id: `${group}/providers/Microsoft.KeyVault/vaults/absent-vault` }, secretName: 'account-name' } } },
    'not-a-vault': { name: { reference: { keyVault: { id: `${accounts}/preflightkvnew01` }, secretName: 'account-name' } } },
  })) {
    const result = await deploy(name, body, parameters);
    assert.deepEqual([result.status, result.body.error.code], [501, 'GlobalStackTemplateParameterNotImplemented'], name);
  }
  assert.equal((await stored()).length, 4);
});

test('malformed templates are template errors, not internal ones', async t => {
  const deep = depth => `[${'toLower('.repeat(depth)}'preflightdeep01'${')'.repeat(depth)}]`;
  for (const [name, body, pattern] of [
    ['null-resource', template([null]), /resource must be an object/],
    ['null-child', template([account('preflightbad01', { resources: [null] })]), /resource must be an object/],
    ['null-symbolic', template({ a: null }, { languageVersion: '2.0' }), /resource must be an object/],
    ['null-output', template([], { outputs: { a: null } }), /output 'a' must be an object/],
    ['null-parameter', template([], { parameters: { a: null } }), /Parameter 'a' requires a type/],
    ['deep-expression', template([account(deep(2500))]), /nested more than 256 levels/],
    ['deep-variable', template([account("[variables('name')]")], { variables: { name: deep(300) } }), /nested more than 256 levels/],
  ]) {
    await t.test(name, async t => rejected(t, name, body, undefined, pattern));
  }
  const { deploy } = await fixture(t);
  const allowed = await deploy('deep-enough', template([account(deep(100))]));
  assert.equal(allowed.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(allowed.body));
});

const storeRoute = { subscriptionId: subscription, resourceGroupName: 'preflight-check', providerNamespace: 'Microsoft.Storage', typePath: 'storageAccounts/preflightstore01' };
const storePut = (store, body, extra = {}) => store.putResource({ ...storeRoute, apiVersion: '2023-05-01', capability: capabilityForResourceType('Microsoft.Storage/storageAccounts'), body, ...extra });
const failure = { code: 'InternalServerError', message: 'An unexpected error occurred.' };

test('only a write that asks for it recovers a resource whose provisioning failed', () => {
  const store = new ResourceStore();
  store.putResourceGroup(subscription, 'preflight-check', { location: 'westus2' });
  storePut(store, { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} });
  store.holdProvisioning(storeRoute, { state: 'Creating', until: Date.now() - 1, terminalStatus: 'Failed', error: failure });
  store.settleHeldProvisioning();
  assert.equal(store.getResource(storeRoute).properties.provisioningState, 'Failed');

  const partial = storePut(store, { properties: { runtimeState: 'Stopped' } });
  assert.deepEqual(partial.resource.properties.error, failure, 'an internal partial write keeps the failure');
  for (let read = 0; read < 3; read += 1) assert.equal(store.getResource(storeRoute).properties.provisioningState, 'Failed');
  assert.deepEqual(store.getResource(storeRoute).properties.error, failure);

  const whole = storePut(store, { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} }, { recoverFailedProvisioning: true });
  assert.deepEqual([whole.resource.properties.provisioningState, whole.resource.properties.error], ['Succeeded', undefined]);
  assert.deepEqual([store.getResource(storeRoute).properties.provisioningState, store.getResource(storeRoute).properties.error], ['Succeeded', undefined]);
});

test('a write while a failure is still pending does not cancel it', () => {
  const store = new ResourceStore();
  store.putResourceGroup(subscription, 'preflight-check', { location: 'westus2' });
  storePut(store, { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} });
  const until = Date.now() + 60000;
  store.holdProvisioning(storeRoute, { state: 'Creating', until, terminalStatus: 'Failed', error: failure });
  storePut(store, { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} }, { recoverFailedProvisioning: true });
  assert.equal(store.getResource(storeRoute).properties.provisioningState, 'Creating');
  store.settleHeldProvisioning(until + 1);
  assert.equal(store.resourceProvisioningState(storeRoute), 'Failed');
  assert.deepEqual(store.resources.get(`${accounts}/preflightstore01`.toLowerCase()).properties.error, failure);
});

test('registry template deployment enables the regional data endpoint', async t => {
  const { deploy, request } = await fixture(t);
  const type = 'Microsoft.ContainerRegistry/registries', apiVersion = '2023-07-01';
  const registry = { type, apiVersion, name: 'images', location: 'West US 2', sku: { name: 'Premium' },
    properties: { dataEndpointEnabled: true } };
  assert.equal((await deploy('endpoints', template([registry]))).status, 201);
  const result = await request('GET', `${group}/providers/${type}/images?api-version=${apiVersion}`);
  assert.deepEqual(result.body.properties.dataEndpointHostNames, ['images.westus2.data.azurecr.io']);
});

test('registry network rules can reference other resources during validation', async t => {
  const { request } = await fixture(t);
  const source = { type: 'Microsoft.ContainerRegistry/registries', name: 'myregistry', apiVersion: '2023-07-01',
    location: 'westus2', sku: { name: 'Premium' }, tags: { action: 'Allow', value: '203.0.113.24' }, properties: {} };
  const rules = "reference(resourceId('Microsoft.ContainerRegistry/registries','myregistry'),'2023-07-01').networkRuleSet";
  const value = "[reference(resourceId('Microsoft.Network/publicIPAddresses','outbound'),'2023-09-01').ipAddress]";
  for (const networkRuleSet of [
    `[${rules}]`, { defaultAction: `[${rules}.defaultAction]`, ipRules: `[${rules}.ipRules]` },
    { ipRules: [{ action: 'Allow', value }] },
    { ipRules: ["[reference(resourceId('Microsoft.ContainerRegistry/registries','myregistry'),'2023-07-01','Full').tags]"] },
    { ipRules: [{ action: `[${rules}.defaultAction]`, value: '203.0.113.24' }] },
  ]) {
    const copy = { ...source, name: 'registrycopy', apiVersion: '2023-11-01-preview', properties: { networkRuleSet } };
    const result = await request('POST', deployment('rules').replace('?', '/validate?'),
      { properties: { mode: 'Incremental', template: template([source, copy]) } });
    assert.equal(result.status, 200);
  }
});

test('vault access policies can depend on a new identity', async t => {
  const { deploy, request } = await fixture(t);
  const identity = { type: 'Microsoft.ManagedIdentity/userAssignedIdentities', name: 'reader', apiVersion: '2023-01-31', location: 'westus2' };
  const id = "resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', 'reader')";
  const vault = { type: 'Microsoft.KeyVault/vaults', name: 'policy-vault', location: 'westus2', apiVersion: '2023-07-01',
    dependsOn: [`[${id}]`], properties: { tenantId: subscription, sku: { family: 'A', name: 'standard' }, accessPolicies: '[[x]' } };
  const path = `${group}/providers/${vault.type}/${vault.name}?api-version=${vault.apiVersion}`;
  const plan = template([identity, vault]);
  const validate = () => request('POST', deployment('policies').replace('?', '/validate?'), { properties: { mode: 'Incremental', template: plan } });
  assert.equal((await validate()).status, 400);
  assert.equal((await request('GET', path)).status, 404);
  vault.properties.accessPolicies = `[if(empty(reference(${id}, '2023-01-31').principalId), json('[]'), 'invalid')]`;
  assert.equal((await validate()).status, 200);
  await deploy('invalid-policies', plan);
  const failed = (await request('GET', deployment('invalid-policies'))).body.properties;
  assert.equal(failed.provisioningState, 'Failed');
  assert.equal(failed.error.details[0].code, 'BadRequest');
  assert.equal(failed.error.details[0].message, 'Bad JSON content found in the request.');
  assert.equal((await request('GET', path)).status, 404);
  vault.properties.accessPolicies = `[if(empty(reference(${id}, '2023-01-31').principalId), 'invalid', json('[]'))]`;
  assert.equal((await validate()).status, 200);
  assert.equal((await deploy('policies', plan)).body.properties.provisioningState, 'Succeeded');
  assert.deepEqual((await request('GET', path)).body.properties.accessPolicies, []);
});

for (const mode of ['PUT', 'deployment']) test(`vault contents survive a repeated ${mode}`, async t => {
  const { request, deploy, runtime } = await fixture(t);
  const vaultName = 'repeat-vault', router = runtime.keyVaultRouter;
  const path = `${group}/providers/Microsoft.KeyVault/vaults/${vaultName}?api-version=2023-07-01`;
  const body = { location: 'westus2', properties: { tenantId: subscription, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } };
  const plan = template([{ type: 'Microsoft.KeyVault/vaults', name: vaultName, apiVersion: '2023-07-01', ...body }]);
  const put = async () => {
    if (mode === 'PUT') assert.equal((await request('PUT', path, body)).status, 200);
    else assert.equal((await deploy('repeat', plan)).body.properties.provisioningState, 'Succeeded');
  };
  await put();
  const vault = router.vaults.get(vaultName);
  for (const secretName of ['live', 'gone']) router.setSecret({ vaultName, secretName, value: secretName });
  await router.handler()({ method: 'DELETE', url: '/secrets/gone?api-version=7.4',
    headers: { host: `${vaultName}.vault.azure.net`, authorization: 'Bearer globalstack-local-token' } },
    { writeHead(status) { assert.equal(status, 200); }, end() {} });
  router.createKey({ vaultName, keyName: 'saved' });
  const kid = vault.keys.get('saved').kid;
  await put();
  assert.equal(router.vaults.get(vaultName), vault);
  assert.equal(vault.secrets.get('live').value, 'live');
  assert.ok(vault.deletedSecrets.has('gone'));
  assert.equal(vault.keys.get('saved').kid, kid);
  if (mode === 'deployment') return;

  assert.equal((await request('DELETE', path)).status, 200);
  assert.equal((await request('PUT', path, body)).status, 409);
  assert.equal(router.vaults.has(vaultName), false);
  const purge = `/subscriptions/${subscription}/providers/Microsoft.KeyVault/locations/westus2/deletedVaults/${vaultName}/purge?api-version=2023-07-01`;
  assert.equal((await request('POST', purge)).status, 202);
  await put();
  const fresh = router.vaults.get(vaultName);
  assert.notEqual(fresh, vault);
  assert.deepEqual([fresh.secrets.size, fresh.deletedSecrets.size, fresh.keys.size], [0, 0, 0]);
});

test('vault child PUTs leave certificate-owned keys and secrets in place', async t => {
  const { request, runtime, store } = await fixture(t);
  const path = `${group}/providers/Microsoft.KeyVault/vaults/owned-vault`;
  const api = '?api-version=2023-07-01';
  const properties = { tenantId: subscription, sku: { family: 'A', name: 'standard' }, accessPolicies: [] };
  assert.equal((await request('PUT', path + api, { location: 'westus2', properties })).status, 200);
  const vault = runtime.keyVaultRouter.vaults.get('owned-vault');
  runtime.keyVaultRouter.createKey({ vaultName: 'owned-vault', keyName: 'linked', emitHook: false });
  runtime.keyVaultRouter.setSecret({ vaultName: 'owned-vault', secretName: 'linked', value: crypto.randomUUID(), emitHook: false });
  vault.certificates.set('linked', {});
  vault.deletedCertificates.set('reserved', {});
  for (const [kind, properties] of [['keys', { kty: 'RSA' }], ['secrets', { value: crypto.randomUUID() }]]) {
    for (const body of [null, false]) {
      assert.equal((await request('PUT', `${path}/${kind}/Linked${api}`, body)).status, 400);
    }
    for (const name of ['Linked', 'Reserved']) {
      const id = `${path}/${kind}/${name}`;
      const before = structuredClone(vault[kind]);
      assert.equal((await request('PUT', id + api, { properties })).status, 409);
      assert.equal(store.resources.has(id.toLowerCase()), false);
      assert.deepEqual(vault[kind], before);
    }
  }
});

const vaultProperties = { tenantId: subscription, sku: { family: 'A', name: 'standard' }, accessPolicies: [] };
const vaultBody = { location: 'westus2', properties: vaultProperties };

const recoverVault = { location: 'westus2', properties: { createMode: 'recover' } };
const vaultPath = name => `${group}/providers/Microsoft.KeyVault/vaults/${name}?api-version=2023-07-01`;
const purgePath = name => `/subscriptions/${subscription}/providers/Microsoft.KeyVault/locations/westus2/deletedVaults/${name}/purge?api-version=2023-07-01`;

function recoveryFixture(store = new ResourceStore()) {
  store.putResourceGroup(subscription, 'preflight-check', { location: 'westus2' });
  const runtime = createEmulatorRuntime({ store });
  const request = createReplayTransport({ store, stateContents: createDataPlaneContents(runtime),
    onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource });
  const vaultRequest = vaultName => async (method, url, body, headers = {}) => {
    let status;
    const req = body instanceof Readable ? body : Readable.from(body !== undefined ? [Buffer.from(JSON.stringify(body))] : []);
    await runtime.keyVaultRouter.handler()(Object.assign(req, { method, url: url + '?api-version=7.4',
      headers: { ...headers, host: vaultName + '.vault.azure.net', authorization: 'Bearer ' + localIdentity.accessToken } }),
      { writeHead(code) { status = code; }, end() {} });
    return status;
  };
  return { store, runtime, request, vaultRequest };
}

test('vault recovery restores the original settings and versions only after a valid write', async t => {
  const { request, runtime, store, vaultRequest } = recoveryFixture();
  const vaultName = 'recover-vault', router = runtime.keyVaultRouter;
  const path = vaultPath(vaultName);
  const properties = { tenantId: subscription, sku: { family: 'A', name: 'premium' }, enablePurgeProtection: true,
    softDeleteRetentionInDays: 7, accessPolicies: [{ tenantId: subscription, objectId: crypto.randomUUID(), permissions: { secrets: ['get'] } }] };
  const body = { location: 'westus2', tags: { $cost: 'ops' }, kind: 'vault', identity: { type: 'SystemAssigned' }, properties };
  let now = Date.UTC(2030, 0, 1) + 900;
  store.clock = { now: () => now };
  const created = await request('PUT', path, body);
  assert.equal(created.status, 200);
  const fresh = structuredClone([...store.resources.values()]);
  const again = await request('PUT', path, recoverVault);
  assert.deepEqual([again.status, again.body], [200, created.body]);
  assert.deepEqual([...store.resources.values()], fresh);
  const data = vaultRequest(vaultName);
  const values = [crypto.randomUUID(), crypto.randomUUID()];
  for (const value of values) router.setSecret({ vaultName, secretName: 'live', value, tags: { $cost: 'ops' } });
  router.createKey({ vaultName, keyName: 'saved' });
  const policy = { issuer: { name: 'Self' }, x509_props: { subject: 'CN=example.local' } };
  for (let i = 0; i < 2; i++) assert.equal(await data('POST', '/certificates/site/create', { policy }), 202);
  const original = router.vaults.get(vaultName);
  const versions = [...original.secrets.get('live').versions.keys()];
  assert.equal((await request('DELETE', path)).status, 200);
  assert.equal(await data('GET', '/secrets/live'), 404);
  const checkExport = async () => {
    const state = await request('GET', '/_globalstack/state');
    assert.equal(state.status, 200);
    for (const value of values) assert.ok(!JSON.stringify(state.body).includes(value));
  };
  await checkExport();
  const directory = await mkdtemp(join(tmpdir(), 'vault-recovery-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = createStateDirectory({ store, directory, contents: createDataPlaneContents(runtime) });
  assert.equal(await state.save(), true);
  await state.load();
  const purge = () => request('POST', purgePath(vaultName));
  const refused = await purge();
  assert.equal(refused.status, 405);
  assert.deepEqual(refused.body.error, { code: 'MethodNotAllowed',
    message: 'Operation DeletedVaultPurge is not allowed as purge protection is enabled.' });
  const recover = recoverVault.properties;
  const malformed = [{ enabledForDeployment: 42 }, { enabledForDiskEncryption: [] }, { enabledForTemplateDeployment: 'true' },
    { enableSoftDelete: 0 }, { publicNetworkAccess: false }, { sku: [] }, { tenantId: 42 }, { sku: { name: ['standard'] } }, { accessPolicies: false },
    { enablePurgeProtection: 'x' }, { softDeleteRetentionInDays: [] }, { provisioningState: 42 }, { privateEndpointConnections: 1 }, { softDeleteRetentionInDays: 7.5 }, { networkAcls: 42 }, { enableRbacAuthorization: [] }, { accessPolicies: [false] },
    { accessPolicies: [{ permissions: 42 }] }, { accessPolicies: [{ objectId: 45 }] }, { networkAcls: { ipRules: false } }];
  for (const invalid of [{ location: 42, properties: recover }, { ...recoverVault, identity: 42 }, { ...recoverVault, kind: [] },
    { location: 'westus2', properties: recover, tags: { team: 42 } }, { location: 'westus2', properties: recover, tags: [] },
    ...malformed.map(fields => ({ location: 'westus2', properties: { ...recover, ...fields } }))]) {
    const refused = await request('PUT', path, invalid);
    assert.equal(refused.status, 400);
    assert.notEqual(refused.body.error.code, 'LocationRequired');
    assert.equal(router.vaults.has(vaultName), false);
    assert.equal(store.deletedVaults.size, 1);
  }
  const { resource: retained, children } = structuredClone(store.vaultRecovery.get(store.deletedVaults.get(vaultName)));
  const sent = { location: 'West US 2', identity: { type: 'None' }, kind: 'other', tags: { team: 'other' },
    properties: { ...recover, tenantId: crypto.randomUUID(), sku: { name: 'standard' }, accessPolicies: [],
      enablePurgeProtection: null, networkAcls: null, enabledForDiskEncryption: true } };
  const restored = await request('PUT', path, sent);
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  delete retained.globalstack.lifecycleState;
  retained.tags = sent.tags;
  assert.deepEqual(store.resources.get(retained.id.toLowerCase()), retained);
  for (const child of children) assert.deepEqual(store.resources.get(child.id.toLowerCase()), child);
  assert.deepEqual(restored.body.identity, created.body.identity);
  const vault = router.vaults.get(vaultName);
  assert.equal(await state.save(), true);
  for (const body of [{ ...sent, tags: { team: 'third' } }, recoverVault]) {
    const live = await request('PUT', path, body);
    assert.equal(live.status, 200);
    assert.deepEqual(live.body.tags, sent.tags);
  }
  assert.equal((await request('PUT', path, { ...sent, properties: { ...recover, enablePurgeProtection: 'x' } })).status, 400);
  assert.deepEqual(store.resources.get(retained.id.toLowerCase()), retained);
  const next = recoveryFixture();
  const saved = await createStateDirectory({ store: next.store, directory }).load();
  assert.equal(next.store.deletedVaults.size, 0);
  next.runtime.keyVaultRouter.registerVault({ vaultName });
  createDataPlaneContents(next.runtime).import(saved.dataPlanes);
  const live = next.runtime.keyVaultRouter.vaults.get(vaultName).secrets.get('live');
  assert.deepEqual(live.tags, { $cost: 'ops' });
  assert.deepEqual([...live.versions.values()].map(version => version.value), values);
  assert.equal(vault.keys.get('saved').kid, original.keys.get('saved').kid);
  for (const version of original.certificates.get('site').versions.keys()) {
    assert.equal(await data('GET', '/certificates/site/' + version), 200);
  }
  assert.deepEqual([...vault.secrets.get('live').versions.keys()], versions);
  assert.equal(store.resources.get(path.split('?')[0].toLowerCase() + '/secrets/live').properties.value, values[1]);
  assert.equal(await data('DELETE', '/secrets/live'), 200);
  assert.equal(await data('DELETE', '/deletedsecrets/live'), 403);
  assert.equal(await data('POST', '/deletedsecrets/live/recover'), 200);
  assert.deepEqual([...vault.secrets.get('live').versions.keys()], versions);
  router.setSecret({ vaultName, secretName: 'other', value: crypto.randomUUID() });
  assert.equal(await data('DELETE', '/secrets/other'), 200);
  const scans = t.mock.method(vault.deletedSecrets, 'keys');
  assert.equal(await data('DELETE', '/secrets/live'), 200);
  assert.equal(await data('GET', '/deletedsecrets/live'), 200);
  assert.equal(await data('GET', '/keys'), 200);
  assert.equal(scans.mock.callCount(), 0);
  now += 7 * 86400000 - 500;
  assert.equal(await data('POST', '/deletedsecrets/other/recover'), 200);
  const replacement = { value: crypto.randomUUID() };
  assert.equal(await data('PUT', '/secrets/live', replacement), 409);
  const delayed = Readable.from((async function* () {
    now += 1500;
    yield Buffer.from(JSON.stringify(replacement));
  })());
  assert.equal(await data('PUT', '/secrets/live', delayed), 200);
  assert.equal(vault.deletedSecrets.has('live'), false);
  assert.equal(await data('POST', '/deletedsecrets/live/recover'), 404);
  assert.equal(await data('GET', '/deletedsecrets'), 200);
  assert.equal(vault.deletedSecrets.size, 0);
  assert.equal((await request('DELETE', path)).status, 200);
  now += 7 * 86400000 - 500;
  assert.equal((await request('PUT', path, body)).status, 409);
  assert.equal((await purge()).status, 405);
  now += 1500;
  assert.equal((await purge()).status, 404);
  const nothing = await request('PUT', path, recoverVault);
  assert.equal(nothing.status, 400);
  assert.equal(nothing.body.error.code, 'SoftDeletedVaultDoesNotExist');
  assert.equal((await request('PUT', path, body)).status, 200);
  assert.equal(router.vaults.get(vaultName).keys.size, 0);
});

test('public state keeps the deadline of a deleted vault without its contents', async () => {
  const { request, store, runtime } = recoveryFixture();
  let now = Date.UTC(2030, 0, 1) + 500;
  store.clock = { now: () => now };
  const vaultName = 'export-vault', path = vaultPath(vaultName);
  assert.equal((await request('PUT', path, { ...vaultBody,
    properties: { ...vaultProperties, enablePurgeProtection: true, softDeleteRetentionInDays: 7 } })).status, 200);
  const value = crypto.randomUUID();
  runtime.keyVaultRouter.setSecret({ vaultName, secretName: 'live', value });
  assert.equal((await request('DELETE', path)).status, 200);
  const state = await request('GET', '/_globalstack/state');
  assert.ok(!JSON.stringify(state.body).includes(value));
  assert.equal((await request('PUT', '/_globalstack/state', state.body)).status, 200);
  now += 7 * 86400000 - 1;
  assert.equal((await request('POST', purgePath(vaultName))).status, 405);
  assert.equal((await request('PUT', path, vaultBody)).status, 409);
  now += 1001;
  assert.equal((await request('PUT', path, vaultBody)).status, 200);
});

test('a deleted vault with a malformed deadline is kept and does not break exports', async () => {
  const { request, store } = recoveryFixture();
  assert.equal((await request('PUT', vaultPath('odd-vault'), vaultBody)).status, 200);
  assert.equal((await request('DELETE', vaultPath('odd-vault'))).status, 200);
  const { body } = await request('GET', '/_globalstack/state');
  body.deletedVaults[0].value.properties.scheduledPurgeDate = { toString: 1 };
  assert.equal((await request('PUT', '/_globalstack/state', body)).status, 200);
  assert.equal((await request('GET', '/_globalstack/state')).status, 200);
  assert.equal(store.deletedVaults.size, 1);
});

test('a protected deleted secret is not lost when its name was written again', async () => {
  const { request, runtime, vaultRequest } = recoveryFixture();
  for (const enablePurgeProtection of [true, null]) {
    const vaultName = enablePurgeProtection ? 'guarded-vault' : 'open-vault', data = vaultRequest(vaultName);
    assert.equal((await request('PUT', vaultPath(vaultName), { ...vaultBody, properties: { ...vaultProperties, enablePurgeProtection } })).status, 200);
    const value = crypto.randomUUID();
    assert.equal(await data('PUT', '/secrets/live', { value }), 200);
    assert.equal(await data('DELETE', '/secrets/live'), 200);
    assert.equal((await request('PUT', vaultPath(vaultName).replace('?', '/secrets/live?'), { properties: { value: crypto.randomUUID() } })).status, 201);
    assert.equal(await data('DELETE', '/secrets/live'), enablePurgeProtection ? 409 : 200);
    const { deletedSecrets, secrets } = runtime.keyVaultRouter.vaults.get(vaultName);
    assert.equal(deletedSecrets.get('live').secret.value === value, enablePurgeProtection === true);
    assert.equal(secrets.has('live'), enablePurgeProtection === true);
  }
});

test('restoring a deleted vault snapshot twice preserves an unused RSA key', async () => {
  const { request, runtime, store } = recoveryFixture();
  const vaultName = 'snapshot-vault';
  const path = vaultPath(vaultName);
  assert.equal((await request('PUT', path, vaultBody)).status, 200);
  runtime.keyVaultRouter.createKey({ vaultName, keyName: 'unused' });
  assert.equal((await request('DELETE', path)).status, 200);
  const snapshot = JSON.stringify(serializePrivateState(store));
  const pairs = runtime.keyVaultRouter.pendingPairs();
  async function restore() {
    const next = recoveryFixture();
    const router = next.runtime.keyVaultRouter;
    restoreVaultRecovery(next.store, restoreState(next.store, snapshot));
    router.restorePendingPairs(pairs);
    assert.equal((await next.request('PUT', path, recoverVault)).status, 200);
    const key = router.vaults.get(vaultName).keys.get('unused');
    await router.ensureKeyMaterial(key);
    return { kid: key.kid, publicKey: key.publicKey.export({ format: 'jwk' }) };
  }
  assert.deepEqual(await restore(), await restore());
});

test('expired deleted secrets release certificate names and leave private state without a lookup', async () => {
  const { store, runtime, request, vaultRequest } = recoveryFixture();
  let now = Date.UTC(2030, 0, 1);
  store.clock = { now: () => now };
  const vaultName = 'expiry-vault', data = vaultRequest(vaultName);
  const path = vaultPath(vaultName);
  assert.equal((await request('PUT', path, { ...vaultBody, properties: { ...vaultProperties, softDeleteRetentionInDays: 7 } })).status, 200);
  const value = crypto.randomUUID();
  for (const secretName of ['site', 'archived']) {
    runtime.keyVaultRouter.setSecret({ vaultName, secretName, value });
    assert.equal(await data('DELETE', '/secrets/' + secretName), 200);
  }
  const certificate = { policy: { issuer: { name: 'Self' }, x509_props: { subject: 'CN=example.local' } } };
  const create = () => data('POST', '/certificates/site/create', certificate);
  const contents = createDataPlaneContents(runtime);
  const saved = () => JSON.stringify(serializePrivateState(store, { dataPlanes: contents.export() })).includes(value);
  now += 7 * 86400000 - 1;
  assert.equal(await create(), 409);
  assert.equal(saved(), true);
  const upload = Readable.from((async function* () {
    now += 1001;
    yield Buffer.from(JSON.stringify(certificate));
  })());
  assert.equal(await data('POST', '/certificates/site/create', upload), 202);
  assert.equal(saved(), false);
  runtime.keyVaultRouter.setSecret({ vaultName, secretName: 'retained', value });
  assert.equal(await data('DELETE', '/secrets/retained'), 200);
  now += 1001;
  assert.equal((await request('DELETE', path)).status, 200);
  assert.equal(saved(), true);
  now += 7 * 86400000 - 1;
  assert.equal(saved(), false);
  assert.equal(store.deletedVaults.size, 1);
});

test('null and omitted retention keep the same protected vault deadline', async () => {
  const { store, request } = recoveryFixture();
  const now = Date.UTC(2030, 0, 1);
  store.clock = { now: () => now };
  for (const retention of [{}, { softDeleteRetentionInDays: null }]) {
    const name = 'retention-' + store.deletedVaults.size;
    const path = vaultPath(name);
    const put = fields => request('PUT', path, { location: 'westus2', properties: { ...vaultProperties, ...fields } });
    assert.equal((await put({ enablePurgeProtection: true, softDeleteRetentionInDays: 7 })).status, 200);
    assert.equal((await put(retention)).status, 200);
    for (const wrong of [{ enablePurgeProtection: 'false' }, { enablePurgeProtection: false }]) {
      assert.equal((await put(wrong)).status, 400);
      assert.equal((await request('PATCH', path, { properties: wrong })).status, 400);
    }
    assert.equal((await request('DELETE', path)).status, 200);
    const deleted = store.deletedVaults.get(name).properties;
    assert.equal(deleted.purgeProtectionEnabled, true);
    assert.equal(Date.parse(deleted.scheduledPurgeDate), now + 7 * 86400000);
  }
});

test('legacy vaults accept numeric retention strings and default invalid secret retention to 90 days', async () => {
  const { store, request, runtime, vaultRequest } = recoveryFixture();
  const id = group + '/providers/Microsoft.KeyVault/vaults/legacy-days';
  const path = id + '?api-version=2023-07-01';
  assert.equal((await request('PUT', path, vaultBody)).status, 200);
  const stored = store.resources.get(id.toLowerCase()).properties;
  stored.enablePurgeProtection = true;
  stored.softDeleteRetentionInDays = 0;
  const data = vaultRequest('legacy-days');
  runtime.keyVaultRouter.setSecret({ vaultName: 'legacy-days', secretName: 'live', value: crypto.randomUUID() });
  assert.equal(await data('DELETE', '/secrets/live'), 200);
  const deleted = runtime.keyVaultRouter.vaults.get('legacy-days').deletedSecrets.get('live');
  assert.equal(deleted.scheduledPurgeDate - deleted.deletedDate, 90 * 86400);
  assert.equal(await data('DELETE', '/deletedsecrets/live'), 403);
  assert.equal(await data('POST', '/deletedsecrets/live/recover'), 200);
  stored.softDeleteRetentionInDays = '7';
  await request('GET', path);
  const tags = { team: 'ops' };
  const patched = await request('PATCH', path, { tags });
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.body.tags, tags);
  assert.equal((await request('DELETE', path)).status, 200);
  const { scheduledPurgeDate, deletionDate } = store.deletedVaults.get('legacy-days').properties;
  assert.equal(Date.parse(scheduledPurgeDate) - Date.parse(deletionDate), 7 * 86400000);
  assert.equal((await request('PUT', path, recoverVault)).status, 200);
  assert.deepEqual((await request('GET', path)).body.tags, {});
  Object.assign(store.resources.get(id.toLowerCase()).properties, { softDeleteRetentionInDays: { toString: 1 }, enablePurgeProtection: 'true' });
  assert.equal((await request('PATCH', path, { tags })).status, 200);
  assert.equal((await request('DELETE', path)).status, 200);
  const dates = store.deletedVaults.get('legacy-days').properties;
  assert.equal(Date.parse(dates.scheduledPurgeDate) - Date.parse(dates.deletionDate), 90 * 86400000);
  for (const wrong of [{}, { softDeleteRetentionInDays: 7, enablePurgeProtection: true, sku: { family: 'A', name: { toString: 1 } } }]) {
    Object.assign(store.vaultRecovery.get(store.deletedVaults.get('legacy-days')).resource.properties, wrong);
    assert.equal((await request('PUT', path, recoverVault)).status, 400);
    assert.equal(store.deletedVaults.has('legacy-days'), true);
  }
  store.vaultRecovery.get(store.deletedVaults.get('legacy-days')).resource.properties = null;
  assert.equal((await request('PUT', path, recoverVault)).status, 400);
});

test('legacy vaults can recover into another resource group while retained contents require the original ID', async () => {
  const { store, request, runtime } = recoveryFixture();
  const path = vaultPath('old-vault');
  assert.equal((await request('PUT', path, vaultBody)).status, 200);
  assert.equal((await request('DELETE', path)).status, 200);
  store.putResourceGroup(subscription, 'other', { location: 'westus2' });
  const target = path.replace('preflight-check', 'other');
  const recover = () => request('PUT', target, { ...vaultBody, properties: { ...vaultProperties, createMode: 'recover' } });
  assert.equal((await recover()).status, 409);
  restoreState(store, JSON.stringify(serializeState(store)));
  assert.equal((await recover()).status, 200);
  assert.equal(runtime.keyVaultRouter.vaults.get('old-vault').secrets.size, 0);
  const { body } = await request('GET', target);
  assert.deepEqual((await request('PUT', target, { ...body, tags: { team: 'ops' } })).body.tags, { team: 'ops' });
});

test('a rejected child restore leaves the vault deleted and available for ordinary purge', async () => {
  const { store, request, runtime } = recoveryFixture(new ResourceStore({ maxRecordBytes: 16000 }));
  const vaultName = 'limited-vault', router = runtime.keyVaultRouter;
  const path = vaultPath(vaultName);
  assert.equal((await request('PUT', path, vaultBody)).status, 200);
  router.setSecret({ vaultName, secretName: 'large', value: crypto.randomUUID().repeat(500) });
  assert.equal((await request('DELETE', path)).status, 200);
  assert.equal((await request('PUT', path, recoverVault)).status, 413);
  assert.equal(store.resources.size, 0);
  assert.equal(router.vaults.has(vaultName), false);
  assert.equal((await request('POST', purgePath(vaultName))).status, 202);
  assert.equal((await request('PUT', path, vaultBody)).status, 200);
  assert.equal(router.vaults.get(vaultName).secrets.size, 0);
});

test('individual and group deletion collect vault children without a separate scan per vault', async t => {
  const { store, request, runtime } = recoveryFixture();
  const count = 16;
  for (let i = 0; i < count; i++) {
    const vaultName = 'group-vault-' + i;
    const path = vaultPath(vaultName);
    assert.equal((await request('PUT', path, vaultBody)).status, 200);
    runtime.keyVaultRouter.setSecret({ vaultName, secretName: 'child', value: crypto.randomUUID() });
  }
  const values = t.mock.method(store.resources, 'values');
  const keyScans = t.mock.method(store.resources, 'keys');
  for (let i = 0; i < count / 2; i++) {
    assert.equal((await request('DELETE', vaultPath('group-vault-' + i))).status, 200);
  }
  assert.equal(keyScans.mock.callCount(), count / 2);
  // The existing egress check scans resources once per DELETE.
  assert.ok(values.mock.callCount() <= count / 2);
  const removed = store.listResources(subscription, 'preflight-check');
  t.mock.method(store, 'listResources', () => removed);
  removed.filter = t.mock.fn(removed.filter);
  removed[Symbol.iterator] = t.mock.fn(removed[Symbol.iterator]);
  assert.equal((await request('DELETE', group + '?api-version=2022-09-01')).status, 202);
  assert.equal(removed.filter.mock.callCount(), 0);
  assert.ok(removed[Symbol.iterator].mock.callCount() < count / 2);
  assert.equal(store.deletedVaults.size, count);
  for (const record of store.deletedVaults.values()) {
    const { children } = store.vaultRecovery.get(record);
    assert.deepEqual(children.map(child => child.id), [record.properties.vaultId + '/secrets/child']);
  }
  const scans = t.mock.method(store.deletedVaults, Symbol.iterator);
  const keys = t.mock.method(store.deletedVaults, 'keys');
  for (let i = 0; i < count; i++) {
    assert.equal((await request('POST', purgePath('group-vault-' + i))).status, 202);
  }
  assert.equal(scans.mock.callCount() + keys.mock.callCount(), 0);
});

test('the first save after offline vault expiry removes retained secrets from disk', async t => {
  const { store, runtime, request, vaultRequest } = recoveryFixture();
  let now = Date.UTC(2030, 0, 1);
  store.clock = { now: () => now };
  const vaultName = 'offline-vault';
  const path = vaultPath(vaultName);
  assert.equal((await request('PUT', path, { ...vaultBody, properties: { ...vaultProperties, softDeleteRetentionInDays: 7 } })).status, 200);
  const value = crypto.randomUUID();
  runtime.keyVaultRouter.setSecret({ vaultName, secretName: 'sample', value });
  const earlier = crypto.randomUUID();
  runtime.keyVaultRouter.setSecret({ vaultName, secretName: 'earlier', value: earlier });
  assert.equal(await vaultRequest(vaultName)('DELETE', '/secrets/earlier'), 200);
  now += 86400000;
  assert.equal((await request('DELETE', path)).status, 200);
  const directory = await mkdtemp(join(tmpdir(), 'vault-expiry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = createStateDirectory({ store, directory });
  await state.save();
  const initial = await readFile(state.file, 'utf8');
  assert.ok(initial.includes(value));
  assert.ok(initial.includes(earlier));
  now += 6 * 86400000 + 1000;
  await state.load();
  state.markSaved();
  assert.equal(store.deletedVaults.size, 1);
  assert.equal(await state.save(), true);
  const saved = await readFile(state.file, 'utf8');
  assert.ok(!saved.includes(earlier));
  assert.ok(saved.includes(value));
  assert.equal(await state.save(), false);
  now += 86400000 + 1000;
  await state.load();
  state.markSaved();
  assert.equal(store.deletedVaults.size, 0);
  assert.equal(await state.save(), true);
  assert.ok(!(await readFile(state.file, 'utf8')).includes(value));
  assert.equal(await state.save(), false);
});

test('a lock and a vault policy denial keep recovery pending', async () => {
  const { store, runtime, request } = recoveryFixture(new ResourceStore({ indexGroups: true }));
  const vaultName = 'locked-vault';
  const path = vaultPath(vaultName);
  assert.equal((await request('PUT', path, { ...vaultBody, properties: { ...vaultProperties, enablePurgeProtection: true } })).status, 200);
  for (let i = 0; i < 16; i++) runtime.keyVaultRouter.setSecret({ vaultName, secretName: 'child-' + i, value: crypto.randomUUID() });
  assert.equal((await request('DELETE', path)).status, 200);
  const lock = scope => ({ id: scope + '/providers/Microsoft.Authorization/locks/hold', name: 'hold', properties: { level: 'ReadOnly' } });
  store.managementLocks.set('group', lock(group));
  const recover = () => request('PUT', path, recoverVault);
  assert.equal((await recover()).body.error.code, 'ScopeLocked');
  assert.equal(store.resources.size, 0);
  store.managementLocks.delete('group');
  const scope = '/subscriptions/' + subscription + '/providers/Microsoft.Authorization';
  const definition = scope + '/policyDefinitions/block-vault';
  const version = '?api-version=2023-04-01';
  const policyRule = { if: { field: 'type', equals: 'Microsoft.KeyVault/vaults' }, then: { effect: 'deny' } };
  assert.equal((await request('PUT', definition + version, { properties: { mode: 'All', policyRule } })).status, 201);
  assert.equal((await request('PUT', scope + '/policyAssignments/block' + version, { properties: { policyDefinitionId: definition } })).status, 201);
  const retained = store.vaultRecovery.get(store.deletedVaults.get(vaultName));
  assert.equal((await recover()).status, 403);
  assert.equal(store.vaultRecovery.get(store.deletedVaults.get(vaultName)), retained);
  assert.equal(retained.children.length, 16);
  for (const [name, value] of [['enablePurgeProtection', false], ['enablePurgeProtection', 'false'], ['enablePurgeProtection', null], ['softDeleteRetentionInDays', 1]]) {
    const field = 'Microsoft.KeyVault/vaults/' + name;
    const details = { roleDefinitionIds: ['/providers/Microsoft.Authorization/roleDefinitions/f25e0fa2-a7c8-4377-a976-54943a77a395'],
      operations: [{ operation: 'addOrReplace', field, value }] };
    assert.ok((await request('PUT', definition + version, { properties: { mode: 'All',
      policyRule: { if: policyRule.if, then: { effect: 'modify', details } } } })).status < 300);
    assert.equal((await recover()).body.error.code, 'GlobalStackPolicyEffectNotSupported');
  }
  assert.equal(store.vaultRecovery.get(store.deletedVaults.get(vaultName)), retained);
  assert.equal(store.resources.size, 0);
  assert.equal(runtime.keyVaultRouter.vaults.has(vaultName), false);
  const effect = then => request('PUT', definition + version, { properties: { mode: 'All', policyRule: {
    if: { allOf: [policyRule.if, { field: 'Microsoft.KeyVault/vaults/enablePurgeProtection', notEquals: true }] }, then } } });
  const append = { effect: 'append', details: [{ field: 'tags.extra', value: 'x' }] };
  assert.ok((await request('PUT', definition + version, { properties: { mode: 'All', policyRule: { if: policyRule.if, then: append } } })).status < 300);
  const tags = Object.fromEntries(Array.from({ length: 50 }, (_, i) => ['tag' + i, 'x']));
  assert.equal((await request('PUT', path, { ...recoverVault, tags })).body.error.code, 'TooManyTags');
  assert.equal(store.resources.size, 0);
  assert.equal(store.deletedVaults.size, 1);
  assert.ok((await effect({ effect: 'deny' })).status < 300);
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [{ type: 'Microsoft.KeyVault/vaults', apiVersion: '2023-07-01', name: vaultName, ...recoverVault,
      properties: { ...vaultProperties, ...recoverVault.properties } }] };
  const deployed = await request('PUT', deployment('recover'), { properties: { mode: 'Incremental', template } });
  assert.ok(deployed.status < 300, JSON.stringify(deployed.body));
  assert.equal(store.resources.groupKeys(group.toLowerCase() + '/providers/').length, 17);
});

test('a delayed recovery leaves a newer deletion alone, and an injected fault does not fail recovery', async () => {
  const { store, request } = recoveryFixture();
  const path = vaultPath('retry-vault');
  const handle = createArmRequestHandler({ store });
  async function put(chunks, options) {
    const req = Object.assign(Readable.from(chunks), { method: 'PUT', url: path }, options, {
      headers: { authorization: 'Bearer ' + localIdentity.accessToken, 'transfer-encoding': 'chunked' },
    });
    let status;
    await handle(req, { setHeader() {}, writeHead(code) { status = code; }, end() {} });
    return status;
  }
  assert.equal((await request('PUT', path, vaultBody)).status, 200);
  assert.equal((await request('DELETE', path)).status, 200);
  async function* delayed() {
    yield Buffer.from('{');
    assert.equal((await request('PUT', path, recoverVault)).status, 200);
    assert.equal((await request('DELETE', path)).status, 200);
    yield Buffer.from(JSON.stringify(recoverVault).slice(1));
  }
  assert.equal(await put(delayed()), 409);
  assert.equal(store.deletedVaults.size, 1);
  store.clock = { now: () => Date.now() + 91 * 86400000 };
  assert.equal(await put((async function* () {
    yield Buffer.from('{');
    assert.equal((await request('GET', purgePath('retry-vault').replace('/purge', ''))).status, 404);
    yield Buffer.from(JSON.stringify(vaultBody).slice(1));
  })()), 200);
  assert.equal((await request('DELETE', path)).status, 200);
  assert.equal(store.deletedVaults.size, 1);
  for (const contents of [true, false]) {
    if (!contents) {
      assert.equal((await request('DELETE', path)).status, 200);
      store.vaultRecovery = new WeakMap();
    }
    const properties = contents ? recoverVault.properties : { ...vaultProperties, ...recoverVault.properties };
    assert.equal(await put([Buffer.from(JSON.stringify({ ...recoverVault, properties }))], {
      provisioningFault: () => ({ durationMs: 0, error: { code: 'Conflict', message: 'Provisioning failed.' } }) }), 200);
    // A vault without retained contents is provisioned like a new one.
    if (!contents) await request('GET', path);
    assert.equal((await request('GET', path)).body.properties.provisioningState, 'Succeeded');
  }
  const fault = { durationMs: 1000, error: { code: 'Conflict', message: 'Provisioning failed.' } };
  assert.ok(await put([Buffer.from(JSON.stringify(vaultBody))], { provisioningFault: () => fault }) < 300);
  assert.notEqual((await request('GET', path)).body.properties.provisioningState, 'Succeeded');
  assert.equal((await request('DELETE', path)).status, 200);
  assert.equal((await request('PUT', path, recoverVault)).status, 200);
  store.clock = { now: () => Date.now() + 200 * 86400000 };
  assert.equal((await request('GET', path)).body.properties.provisioningState, 'Succeeded');
});
