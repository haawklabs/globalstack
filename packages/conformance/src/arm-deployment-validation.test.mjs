import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';
import { validateSearchServiceName } from '../../azure-control-plane/src/search-validation.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const subscriptionId = '00000000-0000-0000-0000-000000000000';
const deploymentName = 'independent-validation';
const route = `/subscriptions/${subscriptionId}/providers/Microsoft.Resources/deployments/${deploymentName}`;
const captured = JSON.parse(await readFile(new URL('../../../fixtures/azure-scenario-captures/search-validation-requests.json', import.meta.url)));
const request = index => JSON.parse(JSON.stringify(captured[index].request)
  .replaceAll('<subscription>', subscriptionId).replaceAll('<deployment>', deploymentName).replaceAll('<group>', 'rg-independent'));
const schema = 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#';
const validate = body => validateDeployment({ subscriptionId, deploymentName, body });

test('validation distinguishes unreadable ARM documents from invalid template schemas', () => {
  const document = { $schema: schema, contentVersion: '1.0.0.0', resources: [] };
  const check = template => validate({ properties: { mode: 'Incremental', template } });
  assert.equal(check(document).status, 200);
  for (const key of Object.keys(document)) {
    const incomplete = { ...document };
    delete incomplete[key];
    assert.equal(check(incomplete).body.error.code, 'InvalidRequestContent');
  }
  for (const fields of [{ resources: 'invalid' }, { outputs: [] }, { variables: [] }, { parameters: [] }, { unexpected: true }]) {
    assert.equal(check({ ...document, ...fields }).body.error.code, 'InvalidRequestContent');
  }
  assert.equal(check({ ...document, $schema: 'https://example.invalid/schema' }).body.error.code, 'InvalidTemplate');
});

test('frozen Azure requests distinguish template and provider checks without mutation', async () => {
  const store = new ResourceStore();
  let callbacks = 0;
  const server = createArmServer({ store, onResourcePut: () => callbacks++, onResourceDelete: () => callbacks++ });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const send = (method, path, body) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  try {
    for (const [index, expected] of [[0, 400], [1, 200], [2, 400], [3, 200]]) {
      const response = await send('POST', `${route}/validate?api-version=2025-04-01`, request(index));
      assert.equal(response.status, expected);
      const body = await response.json();
      if (index === 0) {
        assert.equal(body.error.code, 'InvalidTemplate');
        assert.equal(body.error.additionalInfo[0].info.path, 'properties.template.parameters.location');
      }
      if (index === 2) {
        assert.equal(body.error.code, 'InvalidTemplateDeployment');
        assert.equal(body.error.details[0].code, 'InvalidServiceName');
      }
      if (expected === 200) assert.equal(body.properties.provisioningState, 'Succeeded');
    }
    assert.deepEqual(store.listResourceGroups(subscriptionId), []);
    assert.equal(store.getDeployment({ subscriptionId, deploymentName }), null);
    assert.equal(callbacks, 0);
    for (const method of ['PUT', 'DELETE', 'GET']) {
      const response = await send(method, `${route}/validate?api-version=2025-04-01`, method === 'PUT' ? request(3) : undefined);
      assert.ok(response.status >= 400, `${method} on an action must not deploy or read the parent`);
      await response.arrayBuffer();
    }
    assert.deepEqual(store.listResourceGroups(subscriptionId), []);
    assert.equal(callbacks, 0);
    const noVersion = await send('POST', `${route}/validate`, request(3));
    assert.equal(noVersion.status, 400);
    assert.equal((await noVersion.json()).error.code, 'MissingApiVersionParameter');
    store.putResourceGroup(subscriptionId, 'rg-independent', { location: 'eastus2' });
    const invalidPut = await send('PUT', `/subscriptions/${subscriptionId}/resourceGroups/rg-independent/providers/Microsoft.Search/searchServices/Bad_Name?api-version=2025-05-01`, {
      location: 'eastus2', sku: { name: 'basic' }, properties: {},
    });
    assert.equal(invalidPut.status, 400);
    assert.equal((await invalidPut.json()).error.code, 'InvalidServiceName');
    assert.equal(callbacks, 0);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('Search name validation applies to unrelated names and documented boundaries', () => {
  for (const name of ['ab', 'another-search-42', 'a'.repeat(60)]) assert.equal(validateSearchServiceName(name), null);
  for (const name of ['Aaa', 'abc_def', '-abc', 'abc-', 'abc--def', 'a', 'a'.repeat(61)]) {
    assert.equal(validateSearchServiceName(name).code, 'InvalidServiceName');
    const body = request(3);
    body.properties.parameters.serviceName.value = name;
    assert.equal(validate(body).body.error.details[0].code, 'InvalidServiceName');
    body.properties.validationLevel = 'Template';
    assert.equal(validate(body).status, 200);
  }
});

test('missing nested parameters cannot borrow an unrelated parent parameter', () => {
  const body = request(3);
  delete body.properties.template.resources[1].properties.parameters.location;
  const result = validate(body);
  assert.equal(result.status, 400);
  assert.equal(result.body.error.code, 'InvalidTemplate');
  assert.equal(result.body.error.additionalInfo[0].info.path, 'properties.template.resources.1.properties.template.parameters.location');
});

test('parameter types, defaults, bounds and allowed values are checked before expansion', () => {
  const template = { $schema: schema, contentVersion: '1.0.0.0', parameters: {
    count: { type: 'int', defaultValue: 3, minValue: 1, maxValue: 4 },
    label: { type: 'string', defaultValue: 'abc', minLength: 2, maxLength: 4, allowedValues: ['abc', 'de'] },
    enabled: { type: 'bool', defaultValue: true },
    items: { type: 'array', defaultValue: ['a'], minLength: 1 },
  }, resources: [] };
  const body = { location: 'eastus2', properties: { mode: 'Incremental', template } };
  assert.equal(validate(body).status, 200);
  for (const parameters of [
    { count: { value: '3' } }, { count: { value: 0 } }, { count: { value: 5 } },
    { label: { value: 'z' } }, { enabled: { value: 'true' } }, { items: { value: [] } },
    { extra: { value: 'not-declared' } },
  ]) assert.equal(validate({ ...body, properties: { ...body.properties, parameters } }).status, 400);
});

test('malformed input and unsupported validation surfaces do not report success', () => {
  for (const body of [null, [], {}, { properties: {} }, { properties: { mode: 'Incremental', template: [] } }]) {
    assert.equal(validate(body).status, 400);
  }
  for (const mutate of [
    body => { body.properties.templateLink = { uri: 'https://example.invalid/template' }; },
    body => { body.properties.parameters.location = { reference: { keyVault: { id: 'unused' }, secretName: 'unused' } }; },
    body => { body.properties.template.resources[1].properties.template.resources[0].type = 'Microsoft.Example/widgets'; },
    body => { body.properties.template.resources[0].location = "[pickZones('Microsoft.Compute', 'virtualMachines', 'westus2')]"; },
  ]) {
    const body = request(3);
    mutate(body);
    const result = validate(body);
    assert.equal(result.status, 501);
    assert.equal(result.body.error.code, 'GlobalStackValidationNotImplemented');
  }
});

test('validation does not echo secure parameter values', () => {
  const body = { properties: { mode: 'Incremental', template: {
    $schema: schema, contentVersion: '1.0.0.0',
    parameters: { password: { type: 'securestring' }, options: { type: 'secureobject' } }, resources: [],
  }, parameters: { password: { value: 'synthetic-sensitive-value' }, options: { value: { secret: 'synthetic-object-value' } } } } };
  const result = validate(body);
  assert.equal(result.status, 200);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-sensitive-value|synthetic-object-value/);
  assert.equal(result.body.properties.parameters.password.type, 'Securestring');
});

test('resource-group validation replays the Azure hosting request without creating plans or history', async () => {
  const body = JSON.parse(await readFile(new URL('../../../fixtures/azure-scenario-captures/web-hosting-validation-request.json', import.meta.url)));
  body.properties.parameters.serviceName.value = 'independent-hosting-check';
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, 'rg-validation', { location: 'westus2' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const path = `/subscriptions/${subscriptionId}/resourceGroups/rg-validation/providers/Microsoft.Resources/deployments/unrelated-name/validate`;
  const send = (method, version = '?api-version=2025-04-01', input = body, extra = '') => fetch(`http://127.0.0.1:${server.address().port}${path}${extra}${version}`, {
    method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
    ...(['POST', 'PUT'].includes(method) ? { body: JSON.stringify(input) } : {}),
  });
  try {
    const response = await send('POST'); assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.properties.provisioningState, 'Succeeded');
    assert.equal(result.properties.validatedResources.length, 2);
    assert.ok(result.properties.validatedResources.every(item => item.id.includes('/resourceGroups/rg-validation/') && item.id.includes('/independent-hosting-check-')));
    const bad = structuredClone(body); delete bad.properties.parameters.location;
    assert.equal((await send('POST', '?api-version=2025-04-01', bad)).status, 400);
    assert.equal((await send('POST', '')).status, 400);
    for (const method of ['GET', 'PUT', 'DELETE']) assert.ok((await send(method)).status >= 400);
    assert.ok((await send('POST', '?api-version=2025-04-01', body, '/extra')).status >= 400);
    assert.equal(store.resources.size, 0);
    assert.equal(store.getDeployment({ subscriptionId, resourceGroupName: 'rg-validation', deploymentName: 'unrelated-name' }), null);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('resource-group validation resolves resourceGroup() properties before checking supplied values', async () => {
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, 'rg-defaults', { location: 'swedencentral' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const path = `/subscriptions/${subscriptionId}/resourceGroups/rg-defaults/providers/Microsoft.Resources/deployments/defaults/validate?api-version=2025-04-01`;
  const template = { $schema: schema, contentVersion: '1.0.0.0', parameters: {
    location: { type: 'string', defaultValue: '[resourceGroup().location]' },
    sku: { type: 'string', defaultValue: 'Standard', allowedValues: ['Standard', 'Premium'] },
  }, resources: [] };
  const send = parameters => fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST',
    headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
    body: JSON.stringify({ properties: { mode: 'Incremental', template, parameters } }) });
  try {
    const valid = await send({});
    assert.equal(valid.status, 200);
    assert.equal((await valid.json()).properties.parameters.location.value, 'swedencentral');
    const invalid = await send({ sku: { value: 'NotASku' } });
    assert.equal(invalid.status, 400);
    const body = await invalid.json();
    assert.equal(body.error.code, 'InvalidTemplate');
    assert.equal(body.error.additionalInfo[0].info.path, 'properties.template.parameters.sku');
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('registered types without a captured shape get the PUT provider checks instead of a 501', async () => {
  const validate = body => validateDeployment({ subscriptionId, resourceGroupName: 'rg1', deploymentName, body });
  const template = resources => ({ properties: { mode: 'Incremental', template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources } } });
  const vault = { type: 'Microsoft.KeyVault/vaults', apiVersion: '2023-07-01', name: 'kv-validate', location: 'westus2',
    properties: { tenantId: '00000000-0000-0000-0000-000000000000', sku: { family: 'A', name: 'standard' }, enableRbacAuthorization: true } };
  const accepted = validate(template([vault]));
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.ok(accepted.body.properties.validatedResources.some(item => item.id.endsWith('/vaults/kv-validate')));

  const topic = { type: 'Microsoft.EventGrid/topics', apiVersion: '2020-06-01', name: 'bad-topic', location: 'westus2', properties: { inputSchema: 'NotASchema' } };
  const rejected = validate(template([topic]));
  assert.equal(rejected.status, 400, 'the same check a PUT applies rejects the resource');
  assert.equal(rejected.body.error.code, 'InvalidTemplateDeployment');
  assert.equal(rejected.body.error.details[0].code, 'InvalidRequest');

  const unknown = validate(template([{ type: 'Microsoft.Example/widgets', apiVersion: '2024-01-01', name: 'w', location: 'westus2' }]));
  assert.equal(unknown.status, 501, 'a type the emulator does not register stays an explicit gap');
});

test('the document worker template, including its site config child, validates at Provider level', async () => {
  const template = JSON.parse(await readFile(new URL('../../../experiments/production-scenarios/document-infra/compiled/worker-app.json', import.meta.url)));
  const parameters = Object.fromEntries(Object.entries({ serviceName: 'gsdoc1', location: 'westeurope', runId: 'r1', imageReference: 'gsdoc1.azurecr.io/worker:1',
    applicationSettings: [{ name: 'A', value: 'b' }] }).map(([name, value]) => [name, { value }]));
  const result = validateDeployment({ subscriptionId, resourceGroupName: 'rg1', resourceGroupLocation: 'westeurope', deploymentName,
    body: { properties: { mode: 'Incremental', template, parameters } }, resourceExists: () => true });
  assert.equal(result.status, 200, JSON.stringify(result.body).slice(0, 400));
  assert.ok(result.body.properties.validatedResources.some(item => /\/sites\/[^/]+\/config\//i.test(item.id)), 'the config child is validated');
});

test('parameter errors use Azure wording and paths', () => {
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    parameters: { name: { type: 'string' }, count: { type: 'int', defaultValue: 1 } }, resources: [] };
  const undeclared = validate({ properties: { mode: 'Incremental', template, parameters: { name: { value: 'a' }, extra: { value: 1 } } } });
  assert.equal(undeclared.status, 400);
  assert.match(undeclared.body.error.message, /The template parameters 'extra' in the parameters file are not valid; .* The only supported parameters for this template are 'name, count'/);
  assert.equal(undeclared.body.error.additionalInfo, undefined, 'an undeclared parameter has no template path');
  const mistyped = validate({ properties: { mode: 'Incremental', template, parameters: { name: { value: 5 } } } });
  assert.equal(mistyped.status, 400);
  assert.match(mistyped.body.error.message, /Template parameter JToken type is not valid\. Expected 'String, Uri'\. Actual 'Integer'\./);
  assert.equal(mistyped.body.error.additionalInfo[0].info.path, 'properties.template.parameters.name.type');
});

test('the Azure CLI deployment body is accepted: unquoted template key, string template and reference() outputs', async () => {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/subscriptions/${subscriptionId}/resourcegroups/rg-cli`;
  const send = (method, path, body) => fetch(`${base}${path}`, {
    method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body });
  const template = JSON.stringify({
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [
      { type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01', name: 'clideploy01', location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } },
      { type: 'Microsoft.KeyVault/vaults', apiVersion: '2023-07-01', name: 'cli-deploy-kv01', location: 'eastus',
        properties: { tenantId: '[subscription().tenantId]', sku: { family: 'A', name: 'standard' }, enableRbacAuthorization: true } },
    ],
    outputs: { vaultUri: { type: 'string', value: "[reference('cli-deploy-kv01').vaultUri]" } },
  }, null, 2);
  // The CLI serialises the rest of the body and then writes the template text under an unquoted key.
  const cliBody = `{"properties": {"parameters": {}, "mode": "Incremental", template:${template}}}`;
  try {
    assert.equal((await send('PUT', '?api-version=2022-09-01', JSON.stringify({ location: 'eastus' }))).status, 201);
    const validated = await send('POST', '/providers/Microsoft.Resources/deployments/cli/validate?api-version=2025-04-01', cliBody);
    assert.equal(validated.status, 200);
    assert.equal((await validated.json()).properties.validatedResources.length, 2);
    assert.equal(store.listResources(subscriptionId, 'rg-cli').length, 0);

    const created = await send('PUT', '/providers/Microsoft.Resources/deployments/cli?api-version=2025-04-01', cliBody);
    assert.ok([200, 201].includes(created.status));
    const deployment = await (await send('GET', '/providers/Microsoft.Resources/deployments/cli?api-version=2025-04-01')).json();
    assert.equal(deployment.properties.provisioningState, 'Succeeded');
    assert.match(deployment.properties.outputs.vaultUri.value, /cli-deploy-kv01/);

    const asString = await send('POST', '/providers/Microsoft.Resources/deployments/cli2/validate?api-version=2025-04-01',
      JSON.stringify({ properties: { mode: 'Incremental', template } }));
    assert.equal(asString.status, 200);

    const broken = await send('POST', '/providers/Microsoft.Resources/deployments/cli3/validate?api-version=2025-04-01', '{"properties": {template:{oops}}');
    assert.equal(broken.status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('a non-default blob service fails the deployment after ARM accepts the request', async t => {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const group = '/subscriptions/' + subscriptionId + '/resourceGroups/invoices';
  const send = (method, path, body) => fetch('http://127.0.0.1:' + server.address().port + group + path, {
    method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  assert.equal((await send('PUT', '?api-version=2022-09-01', { location: 'eastus' })).status, 201);
  const account = { type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01',
    name: 'billingprobe', location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} };
  for (const [name, state, status] of [['invoices/default', 'Failed', 404], ['default/invoices', 'Succeeded', 200]]) {
    const child = { type: account.type + '/blobServices/containers', apiVersion: account.apiVersion,
      name: account.name + '/' + name, properties: { publicAccess: 'None' },
      dependsOn: ["[resourceId('Microsoft.Storage/storageAccounts', 'billingprobe')]"] };
    const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      contentVersion: '1.0.0.0', resources: [account, child] };
    const path = '/providers/Microsoft.Resources/deployments/' + state + '?api-version=2022-09-01';
    const response = await send('PUT', path,
      { properties: { mode: 'Incremental', template } });
    assert.equal(response.status, 201);
    const put = await response.json();
    const { properties } = put.properties.provisioningState === 'Accepted' ? await (await send('GET', path)).json() : put;
    assert.equal(properties.provisioningState, state);
    if (state === 'Failed') {
      assert.equal(properties.error.code, 'DeploymentFailed');
      assert.equal(properties.error.details[0].code, 'HttpResourceNotFound');
    }
    const result = await send('GET', '/providers/Microsoft.Storage/storageAccounts/billingprobe/blobServices/default/containers/invoices?api-version=2023-05-01');
    assert.equal(result.status, status);
    await result.text();
  }
});

test('provider validation defers site plan resolution for the captured Web API version', () => {
  const plan = { type: 'Microsoft.Web/serverfarms', apiVersion: '2023-12-01', name: 'demo-plan',
    location: 'northeurope', sku: { name: 'Y1', tier: 'Dynamic' } };
  const planId = "[resourceId('Microsoft.Web/serverfarms', 'demo-plan')]";
  const app = { type: 'Microsoft.Web/sites', apiVersion: '2023-12-01', name: 'demo-functions',
    location: 'northeurope', kind: 'functionapp', properties: { serverFarmId: planId } };
  const check = (resources, resourceExists) => validateDeployment({ subscriptionId, deploymentName, resourceExists,
    resourceGroupName: 'rg-demo', resourceGroupLocation: 'northeurope', body: { properties: { mode: 'Incremental',
      template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
        contentVersion: '1.0.0.0', resources } } } });
  assert.equal(check([plan, { ...app, dependsOn: [planId] }]).status, 200);
  assert.equal(check([app, plan]).status, 200);
  assert.equal(check([app], id => id.endsWith('/serverfarms/demo-plan')).status, 200);
  assert.equal(check([{ ...app, properties: { serverFarmId: 42 } }]).status, 200);
  assert.equal(check([app]).status, 200);
  assert.equal(check([{ ...plan, sku: { name: 'Y1', tier: 'Basic' } }, app]).status, 200);
  assert.equal(check([plan, { ...app, kind: 'app' }]).status, 200);
  const missing = check([{ ...app, apiVersion: '2024-11-01' }]);
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error.details[0].code, 'NotFound');
});

test('Container Apps provider validation enforces Azure name boundaries and preserves the error chain', () => {
  const check = (name, validationLevel = 'Provider') => {
    const resource = {
      type: 'Microsoft.App/containerApps', apiVersion: '2024-03-01', name, location: 'westus2',
      properties: {
        managedEnvironmentId: "[resourceId('Microsoft.App/managedEnvironments', 'env')]",
        template: { containers: [{ name: 'web', image: 'example.invalid/web:v1', resources: { cpu: 0.5, memory: '1Gi' } }] },
      },
    };
    const template = { $schema: schema, contentVersion: '1.0.0.0', resources: [resource] };
    return validateDeployment({ subscriptionId, deploymentName, resourceGroupName: 'apps',
      body: { properties: { mode: 'Incremental', validationLevel, template } } });
  };
  for (const name of ['ab', 'a1', 'a-9', 'a-b-c', 'a'.repeat(32)]) {
    assert.equal(check(name).status, 200, name);
  }
  for (const name of ['a', '1a', 'aB', 'app--1', 'a-', 'a.b', 'app_01', 'a'.repeat(33)]) {
    const result = check(name);
    assert.equal(result.status, 400, name);
    const { error } = result.body;
    assert.equal(error.code, 'InvalidTemplateDeployment');
    assert.equal(error.details[0].code, 'ValidationForResourceFailed');
    assert.equal(error.details[0].details[0].code, 'ContainerAppInvalidName');
  }
  assert.equal(check('app--1', 'Template').status, 200);
  assert.equal(check('app--1', 'ProviderNoRbac').status, 400);
});

test('nested deployment validation matches Microsoft.Resources/deployments case-insensitively', () => {
  const template = {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0',
    resources: [{
      type: 'microsoft.resources/deployments',
      apiVersion: '2022-09-01',
      name: 'nested',
      properties: {
        mode: 'Incremental',
        templateLink: { uri: 'https://example.invalid/nested.json' },
      },
    }],
  };
  const result = validateDeployment({
    subscriptionId: '00000000-0000-0000-0000-000000000000',
    resourceGroupName: 'apps',
    deploymentName: 'check',
    body: { properties: { mode: 'Incremental', template } },
  });
  assert.equal(result.status, 501);
  assert.equal(result.body.error.code, 'GlobalStackValidationNotImplemented');
});

test('mixed-case inline deployments expand their resources and copy loops', () => {
  const nested = { type: 'Microsoft.Resources/deployments', name: 'inner', apiVersion: '2022-09-01',
    properties: { mode: 'Incremental', template: { $schema: schema, contentVersion: '1.0.0.0', resources: [] } } };
  const check = resource => validateDeployment({ subscriptionId, deploymentName, resourceGroupName: 'apps',
    body: { properties: { mode: 'Incremental', template: { $schema: schema, contentVersion: '1.0.0.0', resources: [resource] } } } });
  const mixed = { ...nested, type: 'Microsoft.Resources/DEPLOYMENTS' };
  const expected = check(nested);
  assert.equal(expected.status, 200);
  assert.equal(check(mixed).status, expected.status);
  const body = request(3);
  const original = validate(body);
  body.properties.template.resources[1].type = mixed.type;
  const result = validate(body);
  assert.equal(result.status, original.status);
  assert.deepEqual(result.body.properties.validatedResources, original.body.properties.validatedResources);
  const loop = { name: "[format('inner{0}', copyIndex())]", copy: { name: 'batch', count: 2 } };
  assert.equal(check({ ...mixed, ...loop }).status, 200);
  assert.equal(check({ ...mixed, copy: loop.copy }).status, 400);
  assert.equal(check({ type: 'microsoft.resources/RESOURCEGROUPS', apiVersion: '2022-09-01', location: 'eastus', ...loop }).status, 200);
});

test('checkRuntimeValues matches roleAssignments and Web/sites types case-insensitively', () => {
  const template = {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0',
    resources: [{
      type: 'microsoft.authorization/roleassignments',
      apiVersion: '2022-04-01',
      name: '00000000-0000-4000-8000-000000000001',
      properties: { principalId: 'not-a-guid', roleDefinitionId: '/subscriptions/0/providers/Microsoft.Authorization/roleDefinitions/r' },
    }],
  };
  const result = validateDeployment({
    subscriptionId: '00000000-0000-0000-0000-000000000000',
    resourceGroupName: 'apps',
    deploymentName: 'check',
    body: { properties: { mode: 'Incremental', template } },
  });
  assert.equal(result.status, 501);
  assert.equal(result.body.error.code, 'GlobalStackValidationNotImplemented');
});

test('mixed-case sites check the registry identity before provider validation', () => {
  const resource = { type: 'Microsoft.Web/SITES', name: 'orders', location: 'eastus', apiVersion: '2023-12-01',
    properties: { siteConfig: { acrUserManagedIdentityID: 'invalid' } } };
  const result = validateDeployment({ subscriptionId, deploymentName, resourceGroupName: 'apps',
    body: { properties: { mode: 'Incremental', template: { $schema: schema, contentVersion: '1.0.0.0', resources: [resource] } } } });
  assert.equal(result.status, 501);
  assert.match(result.body.error.message, /Registry identity IDs/);
});

test('validateDocumentPostgres matches lowercase Microsoft.DBforPostgreSQL resource types', () => {
  const template = {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0',
    resources: [{
      type: 'microsoft.dbforpostgresql/flexibleservers',
      apiVersion: '2023-12-01-preview',
      name: '-bad',
      location: 'westus2',
      properties: {},
    }],
  };
  const result = validateDeployment({
    subscriptionId: '00000000-0000-0000-0000-000000000000',
    resourceGroupName: 'apps',
    deploymentName: 'check',
    body: { properties: { mode: 'Incremental', template } },
  });
  assert.equal(result.status, 400);
  assert.equal(result.body.error.code, 'InvalidTemplate');
});

test('mixed-case PostgreSQL server and child types get the same validation as canonical types', () => {
  const check = resource => validateDeployment({ subscriptionId, deploymentName, resourceGroupName: 'apps',
    body: { properties: { mode: 'Incremental', template: { $schema: schema, contentVersion: '1.0.0.0', resources: [resource] } } } });
  const server = { type: 'Microsoft.DBforPostgreSQL/flexibleServers', apiVersion: '2023-12-01-preview', name: '-bad', location: 'westus2', properties: {} };
  const resources = [server,
    { ...server, type: `${server.type}/administrators`, name: 'pg-docs/not-a-guid', properties: { principalType: 'User' } },
    { ...server, type: `${server.type}/databases`, name: 'pg-docs/other', properties: { charset: 'LATIN1' } }];
  const outcome = result => [result.status, result.body.error?.code, result.body.error?.message];
  for (const resource of resources) {
    const canonical = check(resource);
    assert.ok(canonical.status >= 400, resource.type);
    for (const type of [resource.type.toUpperCase(), resource.type.toLowerCase()]) {
      assert.deepEqual(outcome(check({ ...resource, type })), outcome(canonical), type);
    }
  }
});
