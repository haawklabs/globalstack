import { createReplayTransport } from './arm-replay-transport.mjs';
import { graderResources } from '../../../apps/emulator/grader.mjs';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { evaluateArmValue, expandDeploymentTemplate } from '../../azure-control-plane/src/server-support.mjs';

// These checks read the emulator's own diagnostics, which Azure bodies leave out by default.
process.env.GLOBALSTACK_ARM_DIAGNOSTICS = 'include';

const subscription = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${subscription}/resourceGroups/dependency-check`;
const account = `${group}/providers/Microsoft.Storage/storageAccounts/independentstorage`;
const queue = `${account}/queueServices/default/queues/event-arrivals`;
const topic = `${group}/providers/Microsoft.EventGrid/systemTopics/independent-topic`;
const roleName = '11111111-2222-4333-8444-555555555555';
const role = `${queue}/providers/Microsoft.Authorization/roleAssignments/${roleName}`;
const deployment = `${group}/providers/Microsoft.Resources/deployments/ordering?api-version=2025-04-01`;

test('a template assigns a catalog role at resource scope', async () => {
  const request = createReplayTransport();
  await request('PUT', `${group}?api-version=2025-04-01`, { location: 'westus2' });
  const roleDefinitionId = `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/30b3bcf2-670a-4bdc-8669-7e0ae0c0dfda`;
  const resources = [
    { type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01', name: 'independentstorage',
      location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} },
    { type: 'Microsoft.Authorization/roleAssignments', apiVersion: '2022-04-01', name: roleName,
      scope: 'Microsoft.Storage/storageAccounts/independentstorage', dependsOn: [account],
      properties: { principalId: '00000000-0000-0000-0000-000000000101', principalType: 'ServicePrincipal', roleDefinitionId } },
  ];
  const result = await request('PUT', deployment, { properties: { mode: 'Incremental', template: { resources } } });
  assert.equal(result.status, 201);
  const read = await request('GET', `${account}/providers/Microsoft.Authorization/roleAssignments/${roleName}?api-version=2022-04-01`);
  assert.equal(read.body.properties.roleDefinitionId, roleDefinitionId);
});

async function fixture(t) {
  const store = new ResourceStore();
  store.putResourceGroup(subscription, 'dependency-check', { location: 'westus2' });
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
  return { store, request };
}

test('compiled Bicep resolves an identity after creation and retains resource-scoped roles', async t => {
  const { request } = await fixture(t);
  await request('PUT', `${account}?api-version=2023-05-01`, { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} });
  for (let i = 0; i < 6; i++) await request('GET', `${account}?api-version=2023-05-01`);
  const template = JSON.parse(await readFile(new URL('../../../fixtures/azure-scenario-captures/blob-events-queue-scope.template.json', import.meta.url)));
  // This test covers ARM dependencies and roles, not the unfinished Event Grid delivery path.
  template.resources = template.resources.filter(resource => resource.type !== 'Microsoft.EventGrid/systemTopics/eventSubscriptions').reverse();
  delete template.outputs.eventSubscriptionId;
  template.outputs.principal = { type: 'string', value: `[reference('${topic}', '2025-02-15', 'Full').identity.principalId]` };
  const body = { properties: { mode: 'Incremental', template, parameters: Object.fromEntries(Object.entries({
    accountName: 'independentstorage', topicName: 'independent-topic', roleName, runId: 'independent', location: 'westus2',
  }).map(([key, value]) => [key, { value }])) } };
  const deployed = await request('PUT', deployment, body);
  assert.equal(deployed.status, 201, JSON.stringify(deployed.body));
  const identity = (await request('GET', `${topic}?api-version=2025-02-15`)).body.identity.principalId;
  const created = await request('GET', `${role}?api-version=2022-04-01`);
  assert.equal(created.status, 200);
  assert.equal(created.body.id, role);
  assert.equal(created.body.properties.scope, queue);
  assert.equal(created.body.properties.principalId, identity);
  assert.equal(deployed.body.properties.outputs.principal.value, identity);
  const steps = deployed.body.properties.globalstackDeploymentSteps.map(step => step.id);
  assert.ok(steps.indexOf(role) > steps.indexOf(topic));
  assert.ok(steps.indexOf(role) > steps.indexOf(queue));
  assert.equal((await request('PUT', deployment, body)).status, 200);
  const changed = { properties: { ...created.body.properties, principalId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' } };
  const rejected = await request('PUT', `${role}?api-version=2022-04-01`, changed);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error.code, 'RoleAssignmentUpdateNotPermitted');
  assert.equal((await request('GET', `${role}?api-version=2022-04-01`)).body.properties.principalId, identity);
  assert.equal((await request('DELETE', `${role}?api-version=2022-04-01`)).status, 200);
  assert.equal((await request('GET', `${role}?api-version=2022-04-01`)).status, 404);
  assert.equal((await request('DELETE', `${role}?api-version=2022-04-01`)).status, 204);
});

test('explicit dependencies override declaration order and cycles fail before writes', async t => {
  const { request } = await fixture(t);
  const resource = name => ({ type: 'Microsoft.EventGrid/systemTopics', apiVersion: '2025-02-15', name,
    location: 'westus2', properties: { topicType: 'Microsoft.Storage.StorageAccounts', source: account } });
  const first = resource('first'), second = resource('second');
  first.dependsOn = [`${group}/providers/Microsoft.EventGrid/systemTopics/second`];
  const expanded = expandDeploymentTemplate({ template: { resources: [first, second] }, subscriptionId: subscription, resourceGroupName: 'dependency-check' });
  assert.deepEqual(expanded.operations.map(op => op.providerRoute.typePath), ['systemTopics/second', 'systemTopics/first']);
  second.dependsOn = [`${group}/providers/Microsoft.EventGrid/systemTopics/first`];
  const result = await request('PUT', deployment, { properties: { template: { resources: [first, second] } } });
  assert.equal(result.status, 400);
  assert.equal(result.body.error.code, 'InvalidTemplate');
  assert.deepEqual(result.body.error.details, []);
  assert.equal((await request('GET', `${group}/providers/Microsoft.EventGrid/systemTopics/first?api-version=2025-02-15`)).status, 404);
});

test('resource references reject missing resources and unsafe properties instead of returning expression text', () => {
  const context = { __resourceLookup: id => id === topic ? { properties: { value: 7 }, identity: { principalId: roleName } } : null };
  assert.equal(evaluateArmValue(`[reference('${topic}', '2025-02-15').value]`, context), 7);
  assert.equal(evaluateArmValue(`[concat('id:', reference('${topic}', '2025-02-15', 'Full').identity.principalId)]`, context), `id:${roleName}`);
  for (const property of ['missing', '__proto__', 'constructor']) {
    assert.throws(() => evaluateArmValue(`[reference('${topic}', '2025-02-15', 'Full').${property}]`, context), { code: 'InvalidTemplate' });
  }
  assert.throws(() => evaluateArmValue("[reference('/missing', '2025-02-15', 'Full')]", context), { code: 'ResourceNotFound' });
});

test('a missing output reference produces a structured deployment error', async t => {
  const { request } = await fixture(t);
  const result = await request('PUT', deployment, { properties: { template: { resources: [], outputs: {
    missing: { type: 'string', value: "[reference('/missing', '2025-02-15', 'Full').id]" },
  } } } });
  assert.equal(result.status, 404);
  assert.equal(result.body.error.code, 'ResourceNotFound');
});

test('resource and output loops deploy distinct identities and resolve each output reference', async t => {
  const { request } = await fixture(t);
  const template = { resources: [{
    copy: { name: 'identities', count: "[length(createArray('alpha', 'beta'))]" },
    type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31',
    name: "[format('independent-{0}', createArray('alpha', 'beta')[copyIndex()])]",
    location: 'westus2', tags: { sequence: "[format('{0}', copyIndex('identities', 5))]", numericString: '123' },
  }], outputs: { principals: { type: 'array', copy: { count: 2,
    input: "[reference(resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', format('independent-{0}', createArray('alpha', 'beta')[copyIndex()])), '2023-01-31').principalId]",
  } } } };
  const deployed = await request('PUT', deployment, { properties: { template } });
  assert.equal(deployed.status, 201, JSON.stringify(deployed.body));
  const principals = [];
  for (const [index, name] of ['alpha', 'beta'].entries()) {
    const resource = await request('GET', `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/independent-${name}?api-version=2023-01-31`);
    assert.equal(resource.status, 200);
    assert.equal(resource.body.tags.sequence, String(index + 5));
    assert.equal(resource.body.tags.numericString, '123');
    assert.match(resource.body.properties.principalId, /^[0-9a-f-]{36}$/i);
    principals.push(resource.body.properties.principalId);
  }
  assert.notEqual(principals[0], principals[1]);
  assert.deepEqual(deployed.body.properties.outputs.principals.value, principals);
});

test('copy loops reject invalid counts before writes', async t => {
  const { request } = await fixture(t);
  for (const count of [-1, 801, 1.5, '2']) {
    const response = await request('PUT', deployment, { properties: { template: { resources: [{
      type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: 'must-not-exist',
      location: 'westus2', copy: { name: 'invalid', count },
    }] } } });
    assert.equal(response.status, 400);
    assert.equal(response.body.error.code, 'InvalidTemplate');
  }
  const empty = expandDeploymentTemplate({ template: { resources: [{ copy: { name: 'empty', count: 0 } }],
    outputs: { empty: { type: 'array', copy: { count: 0, input: '[copyIndex()]' } } } }, subscriptionId: subscription, resourceGroupName: 'dependency-check' });
  assert.deepEqual(empty.operations, []);
  assert.deepEqual(empty.outputs.empty.value, []);
  assert.throws(() => evaluateArmValue('[copyIndex()]', {}), { code: 'InvalidTemplate' });
  assert.equal((await request('GET', `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/must-not-exist?api-version=2023-01-31`)).status, 404);
});

test('compiled identity map keys resolve to resource IDs instead of expression text', () => {
  const scope = { __subscriptionId: subscription, __resourceGroupName: 'dependency-check', worker: 'independent-worker' };
  const expected = `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/independent-worker`;
  const identity = evaluateArmValue({ type: 'UserAssigned', userAssignedIdentities: {
    "[format('{0}', resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', parameters('worker')))]": {},
  } }, scope);
  assert.deepEqual(identity.userAssignedIdentities, { [expected]: {} });
});

test('ARM issuer URI expressions resolve and unimplemented expressions cannot become literal deployed values', () => {
  assert.equal(evaluateArmValue("[uri(environment().authentication.loginEndpoint, format('{0}/v2.0', parameters('tenant')))]", { tenant: 'example' }), 'https://login.microsoftonline.com/example/v2.0');
  assert.equal(evaluateArmValue("[uri('https://example.test/a/b', '../c?q=1')]", {}), 'https://example.test/c?q=1');
  assert.equal(evaluateArmValue("[uri('https://example.test/a/', 'b')]", {}), 'https://example.test/a/b');
  assert.throws(() => evaluateArmValue("[uri('relative', 'child')]", {}), { code: 'InvalidTemplate' });
  assert.throws(() => evaluateArmValue('[unimplementedFunction()]', {}), { code: 'GlobalStackTemplateExpressionNotImplemented' });
  assert.throws(() => evaluateArmValue('[environment().unsupportedProperty]', {}), { code: 'InvalidTemplate' });
});

test('dependencies on modules, copy loops and symbolic names order the flattened deployment', () => {
  const nested = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', languageVersion: '2.0',
    resources: { vnet: { type: 'Microsoft.Network/virtualNetworks', apiVersion: '2024-05-01', name: 'net', location: 'westus2', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] } } } } };
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', languageVersion: '2.0',
    resources: {
      environment: { type: 'Microsoft.App/managedEnvironments', apiVersion: '2025-01-01', name: 'env', location: 'westus2', properties: {},
        dependsOn: ["[resourceId('Microsoft.Resources/deployments', 'network')]"] },
      plan: { type: 'Microsoft.Web/serverfarms', apiVersion: '2023-12-01', name: 'plan', location: 'westus2', properties: {}, dependsOn: ['pool'] },
      network: { type: 'Microsoft.Resources/deployments', apiVersion: '2025-04-01', name: 'network', dependsOn: ['identity'],
        properties: { mode: 'Incremental', expressionEvaluationOptions: { scope: 'inner' }, template: nested } },
      // The same symbolic name inside the module refers to the module's own resource, not this one.
      vnet: { type: 'Microsoft.Network/publicIPAddresses', apiVersion: '2024-05-01', name: 'ip', location: 'westus2', properties: {} },
      pool: { type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01', copy: { name: 'pool', count: 2 }, name: "[format('pool{0}', copyIndex())]",
        location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} },
      identity: { type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: 'id', location: 'westus2' },
    } };
  const { operations } = expandDeploymentTemplate({ template, subscriptionId: subscription, resourceGroupName: 'dependency-check', resourceGroupLocation: 'westus2' });
  const order = operations.filter(item => item.kind === 'resource').map(item => item.providerRoute.typePath);
  const at = path => order.indexOf(path);
  assert.ok(at('virtualNetworks/net') >= 0 && at('virtualNetworks/net') < at('managedEnvironments/env'), `module resources before their dependents: ${order}`);
  assert.ok(at('userAssignedIdentities/id') < at('virtualNetworks/net'), `module resources after the module's dependencies: ${order}`);
  assert.ok(at('storageAccounts/pool0') < at('serverfarms/plan') && at('storageAccounts/pool1') < at('serverfarms/plan'), `every copy before a symbolic dependent: ${order}`);
});

const network = (extra = {}) => ({ type: 'Microsoft.Network/virtualNetworks', apiVersion: '2024-05-01', name: 'net', location: 'westus2',
  properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] } }, ...extra });
const subnet = (extra = {}) => ({ type: 'Microsoft.Network/virtualNetworks/subnets', apiVersion: '2024-05-01', name: 'net/app',
  properties: { addressPrefix: '10.0.1.0/24' }, ...extra });
const nested = (name, resources, ...dependsOn) => ({ type: 'Microsoft.Resources/deployments', apiVersion: '2025-04-01', name, dependsOn,
  properties: { mode: 'Incremental', template: { resources } } });
const inTemplate = (...dependsOn) => ({ dependsOn });

test('a virtual network can be written again after a nested deployment that wrote it and its subnet', async t => {
  const cases = {
    'after the nested deployment': [[nested('first', [network(), subnet()]), network(inTemplate('first'))], ['net', 'app', 'net']],
    'declared before the nested deployment': [[network(inTemplate('first')), nested('first', [subnet(), network()])], ['net', 'app', 'net']],
    'in a nested deployment after the outer template': [[network(), subnet(), nested('second', [network()], 'net/app')], ['net', 'app', 'net']],
    'in a third nested deployment': [[nested('first', [network()]), nested('child', [subnet()], 'first'), nested('last', [network()], 'child')], ['net', 'app', 'net']],
    'at two levels of nesting': [[nested('outer', [nested('inner', [network(), subnet()]), network(inTemplate('inner'))]), network(inTemplate('outer'))], ['net', 'app', 'net', 'net']],
    'by a nested deployment declared before the network that waits for the subnet': [[nested('first', [network()]), network(inTemplate('net/app')), subnet()], ['net', 'app', 'net']],
    'by a nested deployment declared after the network that waits for the subnet': [[network(inTemplate('net/app')), subnet(), nested('first', [network()])], ['net', 'app', 'net']],
    'by a nested deployment, all inside another one': [[nested('outer', [network(inTemplate('net/app')), subnet(), nested('first', [network()])])], ['net', 'app', 'net']],
    'only by the outer template at first': [[network(), nested('child', [subnet()])], ['net', 'app']],
    'only by another nested deployment': [[nested('child', [subnet()]), nested('parent', [network()])], ['net', 'app']],
  };
  for (const [name, [resources, expected]] of Object.entries(cases)) await t.test(name, async t => {
    const { request } = await fixture(t);
    const result = await request('PUT', deployment, { properties: { mode: 'Incremental', template: { resources } } });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    const steps = result.body.properties.globalstackDeploymentSteps.map(({ id }) => id.split('/').at(-1));
    assert.deepEqual(steps.filter(step => ['net', 'app'].includes(step)), expected);
    assert.equal((await request('GET', `${group}/providers/Microsoft.Network/virtualNetworks/net/subnets/app?api-version=2024-05-01`)).status, 200);
  });
});

test('a subnet can wait for an earlier write of its network once another subnet has done so', async t => {
  const other = network({ name: 'other' }), subnets = [subnet(), subnet({ name: 'other/data' })];
  const writes = [nested('net-1', [network()], 'other/data'), nested('net-2', [network()], 'net/app', 'other/data'), nested('other-1', [other]), nested('other-2', [other], 'net/app')];
  for (const [name, resources] of Object.entries({ 'net first': subnets, 'other first': subnets.toReversed() })) await t.test(name, async t => {
    const { request } = await fixture(t);
    const result = await request('PUT', deployment, { properties: { mode: 'Incremental', template: { resources: [...resources, ...writes] } } });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    const steps = result.body.properties.globalstackDeploymentSteps.map(({ id }) => id.split('/').at(-1));
    assert.deepEqual(steps.filter(step => ['net', 'app', 'other', 'data'].includes(step)).slice(0, 4), ['other', 'data', 'net', 'app']);
  });
});

test('many networks that are written again and wait for each other are put in order in linear time', t => {
  const count = 266, numbers = Array.from({ length: count }, (_, index) => index), subnets = ['a', 'b', 'c'];
  const at = index => network({ name: `net-${index}` });
  const resources = [
    ...numbers.map(index => nested(`subnets-${index}`, subnets.map(name => subnet({ name: `net-${index}/${name}` })))),
    ...numbers.map(index => nested(`first-${index}`, [at(index)], ...index + 1 < count ? [`subnets-${index + 1}`] : [])),
    ...numbers.map(index => nested(`last-${index}`, [at(index)], `subnets-${index}`, ...index ? [`subnets-${index - 1}`] : [])),
  ];
  const started = performance.now();
  const { operations } = expandDeploymentTemplate({ template: { resources }, subscriptionId: subscription, resourceGroupName: 'dependency-check', resourceGroupLocation: 'westus2' });
  const elapsed = performance.now() - started;
  t.diagnostic(`${count} networks: ${Math.round(elapsed)} ms`);
  const order = operations.filter(({ kind }) => kind === 'resource').map(({ providerRoute }) => providerRoute.typePath);
  assert.equal(order.length, count * 5);
  for (const index of numbers) {
    const own = order.filter(path => path.split('/')[1] === `net-${index}`).map(path => path.split('/').length);
    assert.deepEqual(own, [2, 4, 4, 4, 2]);
  }
  assert.ok(elapsed < 2000, `${elapsed} ms`);
});

test('a virtual network that waits for its own subnet is still circular', async t => {
  const cases = {
    'in one template': [network(inTemplate('net/app')), subnet()],
    'in a nested deployment': [nested('first', [network(inTemplate('net/app')), subnet()]), network(inTemplate('first'))],
    'both ways by dependsOn, with another write': [nested('first', [network()]), network(inTemplate('net/app')), subnet(inTemplate('Microsoft.Network/virtualNetworks/net'))],
    'in every write': [nested('first', [network()], 'net/app'), network(inTemplate('net/app')), subnet(), nested('last', [network()], 'net/app')],
    'written only by the outer template': [nested('child', [subnet()]), network(inTemplate('child'))],
    'written only by another nested deployment': [nested('child', [subnet()]), nested('parent', [network()], 'child')],
    'nested deployments that wait for each other': [nested('first', [network(), subnet()], 'second'), nested('second', [network()], 'first')],
  };
  for (const [name, resources] of Object.entries(cases)) await t.test(name, async t => {
    const { request } = await fixture(t);
    const result = await request('PUT', deployment, { properties: { mode: 'Incremental', template: { resources } } });
    assert.equal(result.status, 400, JSON.stringify(result.body));
    assert.match(result.body.error.message, /Circular/);
    assert.equal((await request('GET', `${group}/providers/Microsoft.Network/virtualNetworks/net?api-version=2024-05-01`)).status, 404);
  });
});

test('output copies index application names during validation and deployment', async () => {
  const call = createReplayTransport();
  await call('PUT', group + '?api-version=2021-04-01', { location: 'westus2' });
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    parameters: { suffix: { type: 'string', defaultValue: 'dev' } },
    variables: { applications: [{ name: 'api' }, { name: 'web' }] }, resources: [], outputs: {
      planName: { type: 'string', value: 'staff-plan' },
      siteNames: { type: 'array', copy: { count: "[length(variables('applications'))]",
        input: "[format('{0}-{1}', variables('applications')[copyIndex()].name, parameters('suffix'))]" } },
    } };
  const body = { properties: { mode: 'Incremental', template } };
  assert.equal((await call('POST', deployment.replace('?', '/validate?'), body)).status, 200);
  const result = await call('PUT', deployment, body);
  assert.deepEqual(result.body.properties.outputs, { planName: { type: 'String', value: 'staff-plan' }, siteNames: { type: 'Array', value: ['api-dev', 'web-dev'] } });
});

test('serial resource copies require a positive integer when batchSize is supplied', async () => {
  const call = createReplayTransport();
  await call('PUT', group + '?api-version=2021-04-01', { location: 'westus2' });
  const copy = { name: 'databases', count: "[length(variables('databaseNames'))]", mode: 'serial', batchSize: 1 };
  const identity = { type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', location: 'westus2' };
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    variables: { databaseNames: ['db0', 'db1'] }, resources: [
      { ...identity, name: "[variables('databaseNames')[copyIndex()]]", copy: [copy] },
    ] };
  const body = { properties: { mode: 'Incremental', template } };
  const deploy = () => call('PUT', deployment, body);
  const read = name => call('GET', `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${name}?api-version=2023-01-31`);
  for (const size of [0, 1.5, '1']) {
    copy.batchSize = size;
    assert.equal((await deploy()).status, 400);
    assert.equal((await read('db0')).status, 404);
  }
  copy.batchSize = 1;
  assert.equal((await call('POST', deployment.replace('?', '/validate?'), body)).status, 200);
  assert.equal((await deploy()).status, 201);
  for (const name of template.variables.databaseNames) assert.equal((await read(name)).status, 200);
});

test('a Basic database accepts an empty pool ID', async () => {
  const send = createReplayTransport(), location = 'northeurope', version = '?api-version=2023-08-01-preview';
  const server = group + '/providers/Microsoft.Sql/servers/sw-sql-q7sql';
  await send('PUT', group + '?api-version=2021-04-01', { location });
  await send('PUT', server + version, { location, properties: {} });
  const result = await send('PUT', server + '/databases/sw-db-q7sql' + version, { location, properties: {
    autoPauseDelay: 0, collation: '', createMode: 'Default', elasticPoolId: '', encryptionProtectorAutoRotation: false,
    highAvailabilityReplicaCount: 0, isLedgerOn: false, licenseType: '',
    maintenanceConfigurationId: '/subscriptions/00000000-0000-0000-0000-000000000000/providers/Microsoft.Maintenance/publicMaintenanceConfigurations/SQL_Default',
    minCapacity: 0, readScale: 'Disabled', requestedBackupStorageRedundancy: 'Geo', sampleName: '', secondaryType: '', zoneRedundant: false,
  }, sku: { name: 'Basic' }, tags: {} });
  assert.equal(result.status, 201);
  assert.deepEqual(result.body.sku, { name: 'Basic', tier: 'Basic', capacity: 5 });
  assert.equal(result.body.properties.elasticPoolId, null);
});

test('database copies share a pool on their server and keep it in use', async () => {
  const send = createReplayTransport(), location = 'northeurope', apiVersion = '2023-08-01';
  await send('PUT', group + '?api-version=2021-04-01', { location });
  const server = group + '/providers/Microsoft.Sql/servers/tenant', other = server + '2';
  const call = (method, path, body) => send(method, path + '?api-version=' + apiVersion, body);
  const pool = '/elasticPools/tenant-pool', poolId = "[resourceId('Microsoft.Sql/servers/elasticPools', 'tenant', 'tenant-pool')]";
  const sku = { name: 'StandardPool', tier: 'Standard', capacity: 50 };
  const perDatabaseSettings = { minCapacity: 0, maxCapacity: 50 };
  const database = elasticPoolId => ({ location, sku: { name: 'ElasticPool', tier: 'Standard' },
    properties: { elasticPoolId, collation: 'SQL_Latin1_General_CP1_CI_AS' } });
  const template = { variables: { databaseNames: ['first', 'second'] }, resources: [
    { type: 'Microsoft.Sql/servers', apiVersion, location, name: 'tenant', properties: {} },
    { type: 'Microsoft.Sql/servers/elasticPools', apiVersion, location, name: 'tenant/tenant-pool',
      dependsOn: ["[resourceId('Microsoft.Sql/servers', 'tenant')]"], sku, properties: { perDatabaseSettings } },
    { type: 'Microsoft.Sql/servers/databases', apiVersion, name: "[format('tenant/{0}', variables('databaseNames')[copyIndex()])]",
      copy: { name: 'databases', count: "[length(variables('databaseNames'))]" }, dependsOn: [poolId], ...database(poolId) },
  ], outputs: {
    databaseCount: { type: 'int', value: "[length(variables('databaseNames'))]" },
    poolCapacity: { type: 'int', value: "[reference(resourceId('Microsoft.Sql/servers/elasticPools', 'tenant', 'tenant-pool'), '2023-08-01', 'Full').sku.capacity]" },
    serverName: { type: 'string', value: 'tenant' },
  } };
  const result = await send('PUT', deployment, { properties: { mode: 'Incremental', template } });
  assert.equal(result.body.properties.outputs.poolCapacity.value, 50);
  assert.deepEqual((await call('GET', server + '/elasticPools')).body.value[0].sku, sku);
  const before = (await call('GET', server + pool)).body;
  for (const [poolSku, settings] of [
    ['bad', perDatabaseSettings], [sku, 'bad'], [{ ...sku, name: [] }, perDatabaseSettings], [{ ...sku, tier: 42 }, perDatabaseSettings], [null, perDatabaseSettings], [sku, []],
    [{ ...sku, capacity: 'bad' }, perDatabaseSettings], [sku, { minCapacity: 'bad' }], [sku, { maxCapacity: false }],
  ]) {
    const update = { location, sku: poolSku, properties: { perDatabaseSettings: settings } };
    assert.equal((await call('PUT', server + pool, update)).status, 400);
    assert.deepEqual((await call('GET', server + pool)).body, before);
  }
  assert.equal((await call('PUT', server + pool, [])).status, 400);
  assert.deepEqual((await call('GET', server + pool)).body, before);
  const unlinked = server + '/databases/unlinked';
  assert.equal((await call('PUT', unlinked, { location, sku: database().sku, properties: {} })).status, 400);
  assert.equal((await call('GET', unlinked)).status, 404);
  await call('PUT', other, { location, properties: {} });
  assert.ok((await call('PUT', other + pool, { location, sku, properties: { perDatabaseSettings } })).status < 300);
  for (const id of [server + pool + 'missing', other + pool]) {
    assert.equal((await call('PUT', server + '/databases/first', database(id))).status, 400);
  }
  const first = server + '/databases/first';
  assert.ok((await call('PUT', first, { location, properties: {} })).status < 300);
  assert.equal((await call('DELETE', server + '/elasticPools')).status, 405);
  for (const name of template.variables.databaseNames) {
    assert.equal((await call('GET', server + '/databases/' + name)).body.properties.elasticPoolId, server + pool);
  }
  assert.equal((await call('DELETE', server + pool)).status, 409);
  const standalone = { name: 'S0', tier: 'Standard' };
  const moved = await call('PUT', first, { location, sku: standalone, properties: { elasticPoolId: null } });
  for (const { body } of [moved, await call('GET', first)]) {
    assert.deepEqual(body.sku, { name: 'Standard', tier: 'Standard', capacity: 10 });
    assert.deepEqual(body.properties.currentSku, body.sku);
    assert.equal(body.properties.requestedServiceObjectiveName, 'S0');
    assert.equal(body.properties.elasticPoolId, null);
  }
  assert.deepEqual((await call('GET', server + pool)).body.properties.perDatabaseSettings, perDatabaseSettings);
  await call('DELETE', other + pool);
  assert.equal((await call('GET', other + pool)).status, 404);
  await call('DELETE', server);
  assert.equal((await call('GET', server + pool)).status, 404);
});

function checkSavedLiteral(store, value) {
  const state = structuredClone(serializeState(store));
  const deployment = state.deployments[0].value;
  assert.ok(deployment.templateJson.includes(value));
  delete deployment.templateJson;
  assert.ok(!JSON.stringify(state).includes(value));
}

for (const [parentType, child, apiVersion, properties] of [
  ['Microsoft.ApiManagement/service', 'apiVersionSets', '2024-05-01', { displayName: 'Orders', versioningScheme: 'Segment' }],
  ['Microsoft.App/managedEnvironments', 'storages', '2025-01-01', { azureFile: {
    accountName: 'files', accountKey: 'privateValue', accessMode: 'ReadOnly', shareName: 'data',
  } }],
  ['Microsoft.App/managedEnvironments', 'daprComponents', '2025-01-01', { componentType: 'state.redis', version: 'v1', secrets: [{ name: 'key', value: 'privateValue' }] }],
  ['Microsoft.ContainerService/managedClusters', 'maintenanceConfigurations', '2024-05-01', { timeInWeek: [{ day: 'Monday', hourSlots: [2] }] }],
  ['Microsoft.OperationalInsights/workspaces', 'savedSearches', '2020-08-01', { category: 'Health', displayName: 'Hosts', query: 'Heartbeat | distinct Computer' }],
]) {
  test(child + ' requires its parent and preserves the record on refusal', async () => {
    const store = new ResourceStore(), send = createReplayTransport({ store, recordDeploymentBodies: true });
    const call = (method, path, body) => send(method, path + '?api-version=' + apiVersion, body);
    const parent = group + '/providers/' + parentType + '/sample', list = parent + '/' + child, id = list + '/default';
    const location = 'westus2';
    await call('PUT', group, { location });
    assert.equal((await call('PUT', id, { properties })).status, 404);
    const [providerNamespace, kind] = parentType.split('/');
    store.putResource({ subscriptionId: subscription, resourceGroupName: 'dependency-check', providerNamespace,
      typePath: kind + '/sample', apiVersion, capability: { primaryModes: ['test'] }, body: { location, properties: {} } });
    const parentBefore = structuredClone(store.resources.get(parent.toLowerCase()));
    assert.equal((await call('PUT', id, { properties: {} })).status, 400);
    assert.deepEqual(store.resources.get(parent.toLowerCase()), parentBefore);
    const resources = [{ type: parentType + '/' + child, name: 'sample/default', apiVersion, properties }];
    await send('PUT', deployment, { properties: { mode: 'Incremental', template: { resources } } });
    const before = (await call('GET', id)).body;
    const expected = structuredClone(properties);
    if (properties.secrets) expected.secrets = [{ name: 'key' }];
    if (properties.azureFile) {
      const { accountKey } = properties.azureFile;
      delete expected.azureFile.accountKey;
      assert.ok(JSON.stringify(serializeState(store)).includes(accountKey));
      assert.ok(!JSON.stringify(graderResources(store)).includes(accountKey));
      assert.ok(!JSON.stringify([(await send('GET', deployment)).body, ...store.deploymentOperations.values()]).includes(accountKey));
      const invalid = { ...properties.azureFile, accessMode: 'bad', accountKey: 'replacement' };
      assert.equal((await call('PUT', id, { properties: { azureFile: invalid } })).status, 400);
      assert.ok(!JSON.stringify(serializeState(store)).includes(invalid.accountKey));
      assert.ok(isDeepStrictEqual(store.appSecrets.get(id.toLowerCase()), [{ name: 'accountKey', value: accountKey }]), 'The stored mount credential differs.');
    }
    for (const record of [before, (await call('GET', list)).body.value[0]]) {
      for (const key of Object.keys(expected)) assert.deepEqual(record.properties[key], expected[key]);
    }
    assert.ok(!JSON.stringify(store.exportSnapshot()).includes('privateValue'));
    if (properties.secrets) {
      const graded = graderResources(store);
      assert.ok(!JSON.stringify(graded).includes('privateValue'));
      const [step] = graded.find(item => item.name === 'ordering').properties.globalstackDeploymentSteps;
      assert.deepEqual(step.body.properties.secrets, expected.secrets);
      const action = id + '/listSecrets';
      assert.deepEqual((await call('POST', action)).body, { value: properties.secrets });
      assert.ok(!JSON.stringify([(await send('GET', deployment)).body, ...store.deploymentOperations.values()]).includes('privateValue'));
      const restored = new ResourceStore();
      restoreState(restored, JSON.stringify(serializeState(store)));
      const replay = createReplayTransport({ store: restored });
      const update = { ...expected, secrets: [...expected.secrets, { name: 'new' }] };
      assert.equal((await replay('PUT', id + '?api-version=' + apiVersion, { properties: update })).status, 200);
      assert.deepEqual((await replay('POST', action + '?api-version=' + apiVersion)).body, {
        value: [...properties.secrets, { name: 'new', value: '' }],
      });
      assert.ok(!JSON.stringify(restored.exportSnapshot()).includes('privateValue'));
    }
    assert.equal((await call('PUT', id, { properties: {} })).status, 400);
    if (child === 'apiVersionSets') {
      const api = parent + '/apis/orders';
      await call('PUT', api, { properties: { path: 'orders', displayName: 'Orders', protocols: ['https'], apiVersionSetId: id } });
      assert.equal((await call('DELETE', id)).status, 409);
      assert.equal((await call('DELETE', list)).status, 405);
      assert.deepEqual((await call('GET', id)).body, before);
      await call('DELETE', api);
      assert.equal((await call('PUT', parent + '/apis/other', {
        properties: { path: 'other', displayName: 'Other', protocols: ['https'], apiVersionSetId: { toLowerCase: false } },
      })).status, 201);
    }
    assert.deepEqual((await call('GET', id)).body, before);
    await call('DELETE', id);
    assert.equal((await call('GET', id)).status, 404);
    assert.equal((await call('PUT', id, { properties })).status, 200);
    await call('DELETE', parent);
    assert.equal((await call('GET', id)).status, 404);
    if (properties.secrets) assert.equal((await call('POST', id + '/listSecrets')).status, 404);
    if (JSON.stringify(properties).includes('privateValue')) checkSavedLiteral(store, 'privateValue');
  });
}

test('identity credentials and firewall rules stay with their parent', async () => {
  const location = 'eastus';
  const credential = { issuer: 'https://issuer.example/', subject: 'build', audiences: ['one', 'two'] };
  const mysql = { sku: { name: 'Standard_B1ms', tier: 'Burstable' },
    properties: { administratorLogin: 'dbadmin', administratorLoginPassword: 'LocalTest123!' } };
  const redis = { properties: { sku: { name: 'Basic', family: 'C', capacity: 0 } } };
  for (const [type, apiVersion, parent, child, properties, invalid] of [
    ['Microsoft.ManagedIdentity/userAssignedIdentities', '2023-01-31', {}, 'federatedIdentityCredentials',
      credential, [{ issuer: 'http://issuer.example' }, { issuer: 'https:///' }, { issuer: 'https://iss\nuer.example/' },
        { subject: '' }, { audiences: [] }, { audiences: [1] }]],
    ['Microsoft.DBforMySQL/flexibleServers', '2023-12-30', mysql, 'firewallRules',
      { startIpAddress: '10.0.0.2', endIpAddress: '10.0.0.10' }, [{ endIpAddress: '10.0.0.1' }, { startIpAddress: '::1' }]],
    ['Microsoft.Cache/redis', '2023-08-01', redis, 'firewallRules',
      { startIP: '10.0.0.2', endIP: '10.0.0.2' }, [{ startIP: '10.0.0.10' }, { endIP: '10.0.0.256' }]],
  ]) {
    const store = new ResourceStore();
    const send = createReplayTransport({ store });
    await send('PUT', group + '?api-version=2021-04-01', { location });
    const root = group + '/providers/' + type + '/sample', collection = root + '/' + child, id = collection + '/rule';
    const call = (method, path, body) => send(method, path + '?api-version=' + apiVersion, body);
    assert.equal((await call('PUT', id, { properties })).status, 404);
    const resources = [
      { type, apiVersion, name: 'sample', location, ...parent },
      { type: type + '/' + child, apiVersion, name: 'sample/rule', properties, dependsOn: ["[resourceId('" + type + "', 'sample')]"] },
    ];
    assert.equal((await send('PUT', deployment, { properties: { mode: 'Incremental', template: { resources } } })).status, 201);
    const rule = (await call('GET', id)).body;
    const stored = rule.properties;
    const put = async () => {
      const response = await call('PUT', id, { properties });
      assert.equal(response.status, parent === mysql ? 202 : 200);
      if (parent === mysql) assert.equal(response.body.operation, 'UpsertServerFirewallRulesManagementOperation');
    };
    if (parent === mysql) assert.deepEqual(rule, { id, name: 'rule', type: type + '/' + child, properties });
    for (const key of Object.keys(properties)) assert.deepEqual(stored[key], properties[key]);
    await put();
    if (properties === credential) {
      assert.equal((await call('PUT', id + '2', { properties })).status, 409);
      await call('PUT', root + '2', { location });
      assert.equal((await call('PUT', root + '2/' + child + '/rule', { properties })).status, 200);
    }
    const before = (await call('GET', id)).body;
    for (const patch of invalid) assert.equal((await call('PUT', id, { properties: { ...properties, ...patch } })).status, 400);
    assert.deepEqual((await call('GET', id)).body, before);
    const listed = (await call('GET', collection)).body.value;
    assert.deepEqual(listed.map(item => item.id), [id]);
    if (parent === mysql) assert.deepEqual(listed, [rule]);
    const deleted = await call('DELETE', id);
    if (parent === mysql) {
      assert.equal(deleted.status, 202);
      assert.equal(deleted.body.operation, 'DropServerFirewallRulesManagementOperation');
    }
    assert.equal((await call('GET', id)).status, 404);
    await put();
    await call('DELETE', root);
    assert.equal((await call('GET', id)).status, 404);
  }
});

async function containerAppEnvironments() {
  const store = new ResourceStore(), send = createReplayTransport({ store }), apiVersion = '2025-01-01';
  const call = (method, path, body) => send(method, path + '?api-version=' + apiVersion, body);
  const base = group + '/providers/Microsoft.App/', id = base + 'containerApps/web';
  const environmentId = base + 'managedEnvironments/env', other = environmentId + '2';
  const location = 'eastus';
  await call('PUT', group, { location });
  for (const env of [environmentId, other]) await call('PUT', env, { location, properties: {} });
  const azureFile = { accountName: 'files', accessMode: 'ReadWrite', shareName: 'data' };
  const properties = { azureFile: { ...azureFile, accountKey: 'privateValue' } };
  const template = { volumes: [{ name: 'files', storageType: 'AzureFile', storageName: 'data' }],
    containers: [{ name: 'web', image: 'example', volumeMounts: [{ volumeName: 'files', mountPath: '/data' }] }] };
  return { store, send, call, base, id, environmentId, other, location, azureFile, properties, template, apiVersion };
}

test('container apps resolve file volumes in the selected environment', async () => {
  const { store, send, call, base, id, environmentId, other, location, azureFile, properties, template, apiVersion } = await containerAppEnvironments();
  const storage = await call('PUT', environmentId + '/storages/data', { properties });
  assert.deepEqual(storage.body.properties.azureFile, azureFile);
  const saved = (await call('PUT', id, { location, properties: { environmentId, template } })).body;
  assert.equal(saved.properties.managedEnvironmentId, environmentId);
  assert.equal(saved.properties.environmentId, environmentId);
  assert.deepEqual(saved.properties.template, template);
  for (const alias of ['environmentId', 'managedEnvironmentId']) {
    assert.equal((await call('PUT', id, { location, properties: { [alias]: [environmentId], template } })).status, 404);
  }
  assert.deepEqual((await call('GET', environmentId + '/containerApps')).body.value, [saved]);
  assert.equal((await call('DELETE', environmentId)).status, 409);
  assert.equal((await call('PATCH', id, { properties: { environmentId, managedEnvironmentId: other } })).status, 404);
  assert.equal((await call('PATCH', id, { properties: { environmentId: other } })).body.error.code, 'StorageNotFound');
  await call('PUT', environmentId + '/storages/undefined', { properties });
  for (const storageName of [['data'], undefined]) {
    const volumes = [{ ...template.volumes[0], storageName }];
    assert.equal((await call('PATCH', id, { properties: { template: { ...template, volumes } } })).body.error.code, 'StorageNotFound');
  }
  const suffixed = storageName => ({ properties: { template: { ...template, revisionSuffix: 'v2', volumes: [{ ...template.volumes[0], storageName }] } } });
  assert.equal((await call('PATCH', id, suffixed('missing'))).body.error.code, 'StorageNotFound');
  assert.deepEqual((await call('GET', id)).body, saved);
  assert.equal((await call('PATCH', id, suffixed('data'))).status, 200);
  const ingress = ingress => call('PATCH', id, { properties: { configuration: { ingress } } });
  assert.equal((await ingress(null)).status, 200);
  assert.equal((await ingress({ external: true, targetPort: 80 })).status, 200);
  assert.equal((await ingress(null)).status, 501);
  const outputs = { env: { type: 'string', value: `[reference('${id}', '2025-01-01').environmentId]` } };
  const read = await send('PUT', deployment, { properties: { mode: 'Incremental', template: { resources: [], outputs } } });
  assert.equal(read.body.properties.outputs.env.value, environmentId);
  const moved = await call('PATCH', id, { properties: { environmentId: other, template: { revisionSuffix: 'v3', volumes: [], containers: [{ name: 'web', image: 'example' }] } } });
  assert.equal(moved.body.properties.managedEnvironmentId, other);
  for (const name of ['environmentId', 'managedEnvironmentId']) {
    const state = structuredClone(serializeState(store)), restored = new ResourceStore();
    delete state.resources.find(entry => entry.key === id.toLowerCase()).value.properties[name];
    restoreState(restored, JSON.stringify(state));
    assert.equal(restored.resources.get(id.toLowerCase()).properties[name], other);
  }
  await call('DELETE', environmentId + '/storages/data');
  const resources = [
    { type: 'Microsoft.App/managedEnvironments/storages', name: 'env/data', apiVersion, properties, dependsOn: [base + 'containerApps/backend'] },
    { type: 'Microsoft.App/containerApps', name: 'web', apiVersion, location, properties: { environmentId, template } },
    { type: 'Microsoft.App/containerApps', name: 'backend', apiVersion, location, properties: { environmentId: other, template } },
    { type: 'Microsoft.App/managedEnvironments/storages', name: 'env2/data', apiVersion, properties },
  ];
  const result = await send('PUT', deployment, { properties: { mode: 'Incremental', template: { resources } } });
  assert.equal(result.body.properties.provisioningState, 'Succeeded', JSON.stringify(result.body));
  assert.deepEqual((await call('GET', id)).body.properties.template, template);
  assert.deepEqual((await call('GET', environmentId + '/storages/data')).body.properties.azureFile, azureFile);
});

test('policies see container app storage without its key and both names of the environment', async () => {
  const { store, send, call, base, environmentId, other, location, properties, template, apiVersion } = await containerAppEnvironments();
  const policies = `/subscriptions/${subscription}/providers/Microsoft.Authorization/`, policyVersion = '?api-version=2023-04-01';
  const assign = async (name, policyRule) => {
    await send('PUT', policies + 'policyDefinitions/' + name + policyVersion, { properties: { mode: 'All', policyRule } });
    assert.equal((await send('PUT', `${policies}policyAssignments/${name}${policyVersion}`, { properties: { policyDefinitionId: policies + 'policyDefinitions/' + name } })).status, 201);
  };
  const isStorage = { field: 'type', equals: 'Microsoft.App/managedEnvironments/storages' };
  await assign('readOnly', { if: { allOf: [isStorage, { field: 'Microsoft.App/managedEnvironments/storages/azureFile.accessMode', equals: 'ReadWrite' }] }, then: { effect: 'deny' } });
  const denied = await call('PUT', environmentId + '/storages/late', { properties });
  assert.equal(denied.status, 403);
  assert.doesNotMatch(JSON.stringify(denied.body), /privateValue/);
  const modify = async operation => {
    const policyRule = { if: { field: 'type', equals: 'Microsoft.App/containerApps' }, then: { effect: 'modify', details: {
      roleDefinitionIds: ['/providers/Microsoft.Authorization/roleDefinitions/b24988ac-6180-42a0-ab88-20f7382dd24c'],
      operations: [{ field: 'Microsoft.App/containerApps/managedEnvironmentId', ...operation }] } } };
    assert.ok((await send('PUT', policies + 'policyDefinitions/move' + policyVersion, { properties: { mode: 'All', policyRule } })).status < 300);
    assert.ok((await send('PUT', policies + 'policyAssignments/move' + policyVersion, { location, identity: { type: 'SystemAssigned' },
      properties: { policyDefinitionId: policies + 'policyDefinitions/move' } })).status < 300);
    return call('PUT', base + 'containerApps/moved', { location, properties: { managedEnvironmentId: environmentId, template: { containers: template.containers } } });
  };
  for (const operation of [{ operation: 'addOrReplace', value: other }, { operation: 'remove' }]) assert.equal((await modify(operation)).status, 501);
  assert.equal((await call('GET', base + 'containerApps/moved')).status, 404);
  await modify({ operation: 'addOrReplace', value: other });
  assert.equal((await call('PUT', base + 'containerApps/moved', { location })).status, 501);
  const early = [{ type: 'Microsoft.App/managedEnvironments', name: 'early', apiVersion, location, properties: {} },
    { type: 'Microsoft.App/containerApps', name: 'moved', apiVersion, location, properties: { environmentId, template: { containers: template.containers } } }];
  assert.equal((await send('PUT', deployment, { properties: { mode: 'Incremental', template: { resources: early } } })).status, 501);
  assert.equal((await call('GET', base + 'managedEnvironments/early')).status, 404);
  await send('DELETE', policies + 'policyAssignments/move' + policyVersion);
  await assign('oneEnvironment', { if: { field: 'Microsoft.App/containerApps/managedEnvironmentId', like: '*env2' }, then: { effect: 'deny' } });
  for (const alias of ['environmentId', 'managedEnvironmentId']) {
    assert.equal((await call('PUT', base + 'containerApps/other', { location, properties: { [alias]: other, template: {} } })).status, 403);
  }
  assert.equal((await call('PUT', base + 'containerApps/other', { location, properties: { environmentId: other, managedEnvironmentId: '', template } })).status, 403);
  assert.equal((await call('GET', base + 'containerApps/other')).status, 404);
  const readOnly = { azureFile: { ...properties.azureFile, accessMode: 'ReadOnly' } };
  assert.equal((await call('PUT', environmentId + '/storages/late', { properties: readOnly })).status, 200);
  assert.equal(store.appSecrets.get(`${environmentId}/storages/late`.toLowerCase())[0].value, 'privateValue');
});

test('a new container app environment and app name their completed operation', async () => {
  const store = new ResourceStore(), send = createReplayTransport({ store });
  const base = group + '/providers/Microsoft.App/', version = '?api-version=2025-01-01', location = 'eastus';
  await send('PUT', group + version, { location });
  const environment = { location, properties: {} };
  const template = { containers: [{ name: 'web', image: 'example', env: null }] };
  const app = { location, properties: { managedEnvironmentId: base + 'managedEnvironments/env', template } };
  for (const [path, body] of [['managedEnvironments/env', environment], ['containerApps/web', app]]) {
    const created = await send('PUT', base + path + version, body);
    assert.equal(created.status, 201);
    const operation = new URL(created.headers['azure-asyncoperation']);
    assert.equal((await send('GET', operation.pathname + operation.search)).body.status, 'Succeeded');
    assert.equal((await send('PUT', base + path + version, body)).headers['azure-asyncoperation'], undefined);
  }
  assert.equal('env' in (await send('GET', base + 'containerApps/web' + version)).body.properties.template.containers[0], false);
});

for (const type of ['containerApps', 'jobs']) {
  test(`${type} keeps values outside the resource and returns them through listSecrets`, async () => {
    const store = new ResourceStore();
    store.putResourceGroup(subscription, 'dependency-check');
    const base = group + '/providers/Microsoft.App/';
    const managedEnvironmentId = base + 'managedEnvironments/env';
    const id = base + type + '/worker', action = id + '/listSecrets';
    const replay = createReplayTransport({ store, recordDeploymentBodies: true });
    const call = (method, path, body) => replay(method, path + '?api-version=2025-01-01', body);
    await call('PUT', managedEnvironmentId, { location: 'eastus', properties: {} });
    const template = { containers: [{ name: 'worker', image: 'example' }] };
    const body = secrets => ({ location: 'eastus', properties: { managedEnvironmentId, template, configuration: { secrets } } });
    const literal = { name: 'key', value: 'privateValue' };
    const vault = { name: 'ref', keyVaultUrl: 'https://vault.example/secrets/key', identity: 'system' };
    const resources = [{ type: 'Microsoft.App/' + type, name: 'worker', apiVersion: '2025-01-01',
      ...body([literal, { ...vault, value: 'ignored' }]) }];
    const outputs = { names: { type: 'array', value: `[reference('${id}', '2025-01-01').configuration.secrets]` } };
    const result = await replay('PUT', deployment, { properties: { mode: 'Incremental', template: { resources, outputs } } });
    assert.deepEqual(result.body.properties.outputs.names.value, [{ name: 'key' }, vault]);
    assert.ok(!JSON.stringify(graderResources(store)).includes(literal.value));
    const before = (await call('GET', id)).body;
    assert.deepEqual(before.properties.configuration.secrets, [{ name: 'key' }, vault]);
    assert.deepEqual((await call('POST', action)).body, { value: [literal, vault] });
    assert.ok(!JSON.stringify([store.exportSnapshot(), (await call('GET', base + type)).body]).includes(literal.value));
    if (type === 'containerApps') {
      const invalid = body([{ name: 'key', value: 'changed' }]);
      invalid.properties.template = { containers: [] };
      assert.equal((await call('PATCH', id, invalid)).status, 400);
      assert.deepEqual((await call('GET', id)).body, before);
      assert.deepEqual((await call('POST', action)).body.value, [literal, vault]);
    }
    await call('PUT', id, body([{ ...literal, keyVaultUrl: '' }]));
    assert.deepEqual((await call('POST', action)).body.value, [literal]);
    await call('PUT', id, body([{ name: 'key' }]));
    assert.deepEqual((await call('POST', action)).body.value, [literal]);
    const patch = secrets => call('PATCH', id, { properties: { configuration: { secrets } } });
    assert.equal((await patch([{ name: 'key', value: null }])).status, 200);
    assert.deepEqual((await call('POST', action)).body.value, [literal]);
    await patch([{ ...vault, name: 'key' }]);
    checkSavedLiteral(store, literal.value);
    const tags = { stage: 'next' };
    await call('PATCH', id, { tags, properties: { configuration: { secrets: [literal] },
      template: { containers: [{ name: 'worker', image: 'updated' }] } } });
    const updated = (await call('GET', id)).body;
    assert.deepEqual(updated.tags, tags);
    assert.equal(updated.properties.template.containers[0].image, 'updated');
    assert.deepEqual((await call('POST', action)).body.value, [literal]);
    assert.equal((await call('PUT', id, body())).status, 200);
    assert.equal((await call('GET', id)).body.properties.configuration.secrets, undefined);
    assert.deepEqual((await call('POST', action)).body, { value: [] });
    const repeated = [literal, { name: 'key', value: 'second' }, { ...vault, name: 'key' }];
    await call('PUT', id, body(repeated));
    assert.deepEqual((await call('POST', action)).body.value, repeated);
    const metadata = (await call('GET', id)).body.properties.configuration.secrets;
    assert.equal((await patch(metadata)).status, 200);
    assert.deepEqual((await call('POST', action)).body.value, repeated);
    const unrelated = { location: 'eastus', properties: { managedEnvironmentId, template } };
    assert.equal((await call('PUT', id, unrelated)).status, 200);
    if (type === 'containerApps') {
      assert.ok((await call('GET', id)).body.properties.configuration.ingress == null);
      assert.equal(store.resources.get(id.toLowerCase()).properties.configuration.ingress.fqdn, 'worker.dependency-check.globalstack.local');
      const legacy = structuredClone(serializeState(store));
      delete legacy.resources.find(entry => entry.key === id.toLowerCase()).value.globalstack.syntheticIngress;
      restoreState(store, legacy);
      assert.ok((await call('GET', id)).body.properties.configuration.ingress == null);
      assert.equal((await call('PUT', id, unrelated)).status, 200);
      assert.ok((await call('GET', id)).body.properties.configuration.ingress == null);
    }
    assert.deepEqual((await call('POST', action)).body.value, repeated);
    restoreState(store, JSON.stringify(serializeState(store)));
    assert.deepEqual((await call('POST', action)).body.value, repeated);
    await call('DELETE', id);
    assert.equal((await call('POST', action)).status, 404);
    checkSavedLiteral(store, literal.value);
    if (type === 'containerApps') {
      const ingress = { external: true, transport: 'http', targetPort: 8080 };
      await call('PUT', id, { ...unrelated, properties: { managedEnvironmentId, template, configuration: { ingress } } });
      assert.equal((await call('PUT', id, unrelated)).status, 200);
      assert.equal((await call('PUT', id, { ...unrelated, properties: { managedEnvironmentId, template, configuration: { ingress: null } } })).status, 200);
      assert.deepEqual((await call('GET', id)).body.properties.configuration.ingress,
        { ...ingress, fqdn: 'worker.dependency-check.globalstack.local' });
    }
  });
}
