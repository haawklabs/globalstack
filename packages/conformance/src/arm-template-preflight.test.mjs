import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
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
