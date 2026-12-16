import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const subscription = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${subscription}/resourceGroups/preflight-check`;
const accounts = `${group}/providers/Microsoft.Storage/storageAccounts`;
const deployment = name => `${group}/providers/Microsoft.Resources/deployments/${name}?api-version=2025-04-01`;

async function fixture(t) {
  const store = new ResourceStore();
  store.putResourceGroup(subscription, 'preflight-check', { location: 'westus2' });
  const server = createArmServer({ store });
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
  return { store, request, deploy, stored };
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

test('an unresolved parameter or variable fails wherever it is used', async t => {
  for (const [name, body] of Object.entries({
    'in-property': template([account('preflightuse01', { properties: { minimumTlsVersion: "[parameters('tls')]" } })]),
    'in-tags': template([account('preflightuse02', { tags: { owner: "[variables('owner')]" } })]),
    'in-variable': template([account("[variables('name')]")], { variables: { name: "[toLower(parameters('prefix'))]" } }),
    'in-output': template([account('preflightuse03')], { outputs: { value: { type: 'string', value: "[variables('missing')]" } } }),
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
  const { deploy, stored } = await fixture(t);
  const result = await deploy('runtime-failure', template([
    account('preflightrun01'),
    container('absentaccount01/default/data', { dependsOn: ["[resourceId('Microsoft.Storage/storageAccounts', 'preflightrun01')]"] }),
  ]));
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
