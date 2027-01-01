import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const subscription = '/subscriptions/00000000-0000-0000-0000-000000000000', group = `${subscription}/resourceGroups/apps`;
const version = '?api-version=2022-09-01', schemas = 'https://schema.management.azure.com/schemas/';

/** Validates a template and then deploys it. `ok` and `code` tell what the deployment did. */
async function fixture() {
  const store = new ResourceStore(), { keyVaultRouter } = createEmulatorRuntime({ store });
  const call = createReplayTransport({ store, keyVaultRouter });
  assert.equal((await call('PUT', group + version, { location: 'westeurope' })).status, 201);
  const both = async (template, parameters = {}, name = 'check') => {
    const scope = template.$schema?.includes('subscription') ? subscription : group;
    const path = `${scope}/providers/Microsoft.Resources/deployments/${name}`;
    const body = { ...(scope === subscription ? { location: 'westeurope' } : {}), properties: { mode: 'Incremental', template, parameters } };
    const validation = await call('POST', `${path}/validate${version}`, body), put = await call('PUT', path + version, body);
    const { error, properties } = put.status < 300 ? (await call('GET', path + version)).body : put.body;
    const failure = error ?? properties?.error;
    return { validation, ok: properties?.provisioningState === 'Succeeded', code: failure?.details?.[0]?.code ?? failure?.code, properties, failure };
  };
  return { call, keyVaultRouter, both };
}

const template = (resources, extra) => ({ $schema: `${schemas}2019-04-01/deploymentTemplate.json#`, contentVersion: '1.0.0.0', ...extra, resources });
const forSubscription = resources => ({ ...template(resources), $schema: `${schemas}2018-05-01/subscriptionDeploymentTemplate.json#` });
const symbolic = (resources, extra) => ({ ...template(resources, extra), languageVersion: '2.0' });
const resource = (type, apiVersion) => (name, extra) => ({ type, apiVersion, name, location: 'westeurope', properties: {}, ...extra });
const storage = (name, extra) => resource('Microsoft.Storage/storageAccounts', '2023-05-01')(name, { sku: { name: 'Standard_LRS' }, kind: 'StorageV2', ...extra });
const network = resource('Microsoft.Network/networkSecurityGroups', '2023-09-01'), identity = resource('Microsoft.ManagedIdentity/userAssignedIdentities', '2023-01-31');
const plan = (extra, apiVersion = '2022-09-01') => resource('Microsoft.Web/serverfarms', apiVersion)('plan', { sku: { name: 'B1' }, ...extra });
const site = (extra, apiVersion = '2022-09-01') => resource('Microsoft.Web/sites', apiVersion)('agreement-site', { dependsOn: ['plan'], properties: { serverFarmId: "[resourceId('Microsoft.Web/serverfarms', 'plan')]" }, ...extra });
const nested = (name, inner, values = {}, extra = {}, scope = 'inner') => ({ type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name, ...extra,
  properties: { mode: 'Incremental', expressionEvaluationOptions: { scope }, template: inner, parameters: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value }])) } });
const text = { type: 'string' }, blob = "[reference('agreement01').primaryEndpoints.blob]";
const tagged = template([network('tagged', { tags: { value: "[parameters('value')]" } })], { parameters: { value: text } });
const inheritsLocation = template([storage('agreement02', { location: "[parameters('location')]" })], { parameters: { location: { ...text, defaultValue: '[resourceGroup().location]' } } });
const newGroup = resource('Microsoft.Resources/resourceGroups', '2022-09-01');
const own = '[subscription().subscriptionId]', foreign = '99999999-9999-4999-8999-999999999999';
const output = "[reference('settings').outputs.value.value]", settings = nested('settings', template([], { outputs: { value: { ...text, value: 'x' } } }));
const makesGroup = (name, values, extra) => nested(name, { ...forSubscription([newGroup("[parameters('group')]")]), parameters: { group: text } }, values, { location: 'westeurope', ...extra });
const unchosen = "parameters('settings').url", choice = { first: { type: 'bool', defaultValue: true }, settings: { type: 'object', defaultValue: {} } };
const byDefault = { ...forSubscription([newGroup('[deployment().name]', { location: "[parameters('location')]" })]), parameters: { location: { ...text, defaultValue: '[deployment().location]' } } };
const grant = { type: 'Microsoft.Authorization/roleAssignments', apiVersion: '2022-04-01', name: "[guid('grant')]", properties: { principalType: 'ServicePrincipal', principalId: foreign,
  roleDefinitionId: "[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'acdd72a7-3385-48ef-bd42-f606fba81ae7')]" } };
const whole = nested('module', tagged, {}, { dependsOn: ['settings'] });
whole.properties.parameters.value = `[if(parameters('first'), createObject('value', concat(${output.slice(1, -1)}, 'data')), createObject('value', 'none'))]`;
const forValue = { parameters: { value: text } }, located = template([network('inside', { location: '[resourceGroup().location]' })]);

const accepted = {
  'a site without a kind': template([plan(), site()]),
  'a site without a kind on a Linux plan': template([plan({ kind: 'linux', properties: { reserved: true } }, '2023-12-01'), site({}, '2023-12-01')]),
  'a site on the plan of a module': template([nested('hosting', template([plan()], { outputs: { id: { ...text, value: "[resourceId('Microsoft.Web/serverfarms', 'plan')]" } } })),
    site({ dependsOn: ['hosting'], properties: { serverFarmId: "[reference('hosting').outputs.id.value]" } })]),
  'a module that takes the location of a new resource group': forSubscription([newGroup('fresh'), nested('module', inheritsLocation, {}, { resourceGroup: 'fresh', dependsOn: ['fresh'] })]),
  'a module in a resource group that a later module creates': forSubscription([nested('module', inheritsLocation, {}, { resourceGroup: 'fresh', dependsOn: ["[subscriptionResourceId('Microsoft.Resources/deployments', 'makes')]"] }), makesGroup('makes', { group: 'fresh' })]),
  'a module in a resource group that a skipped module creates': forSubscription([nested('settings', { ...forSubscription([]), outputs: { value: { ...text, value: 'fresh' } } }, {}, { location: 'westeurope' }),
    makesGroup('makes', { group: output }, { dependsOn: ['settings'] }), nested('module', template([storage('agreement01')]), {}, { resourceGroup: 'fresh', dependsOn: ['makes'] })]),
  'modules that name the own subscription and its groups': template([nested('module', forSubscription([newGroup('fresh')]), {}, { subscriptionId: own, location: 'westeurope' }), nested('module', template([])),
    nested('second', template([]), {}, { subscriptionId: own, resourceGroup: 'apps' }), nested('third', template([network('inside')]), {}, { scope: group })]),
  'copies of resource groups and modules': forSubscription([newGroup("[concat('fresh', copyIndex())]", { copy: { name: 'groups', count: 2 } }),
    nested("[concat('module', copyIndex())]", template([network('inside', { location: '[resourceGroup().location]' })]), {}, { resourceGroup: "[concat('fresh', copyIndex())]", dependsOn: ['groups'], copy: { name: 'modules', count: 2 } })]),
  'a computed output of a new account': template([storage('agreement01')], { outputs: { url: { ...text, value: "[format('{0}data', reference('agreement01').primaryEndpoints.blob)]" } } }),
  'a lambda next to a reference()': template([storage('agreement01'), network('tagged', { dependsOn: ['agreement01'], tags: { urls: "[join(map(createArray(reference('agreement01').primaryEndpoints.blob), lambda('url', concat(lambdaVariables('url'), 'data'))), ',')]" } })]),
  'a branch that is not chosen and has no value': template([storage('agreement01'), network('tagged', { dependsOn: ['agreement01'], tags: {
    known: `[format('{0}data', if(parameters('first'), ${blob.slice(1, -1)}, ${unchosen}))]`, unknown: `[if(empty(${blob.slice(1, -1)}), ${unchosen}, 'data')]` } })],
  { parameters: choice, outputs: { url: { ...text, value: `[if(parameters('first'), concat(${blob.slice(1, -1)}, 'data'), ${unchosen})]` } } }),
  'a parameter entry that is one expression': template([settings, whole], { parameters: choice }),
  'a subscription that a skipped module reads from a parameter': template([nested('settings', template([], { outputs: { value: { ...text, value: own } } })),
    nested('module', template([nested('inside', template([network('inside')]), {}, { subscriptionId: "[parameters('value')]", resourceGroup: 'apps' })], forValue), { value: output }, { dependsOn: ['settings'] })]),
  'a module that takes the location of its own deployment': template([nested('fresh', byDefault, {}, { subscriptionId: own, location: 'northeurope' }), nested('module', located, {}, { resourceGroup: 'fresh', dependsOn: ['fresh'] })]),
  'names from the outputs of a loop of modules': symbolic({
    spokes: nested("[format('spoke{0}', copyIndex())]", template([network("[parameters('value')]")], { ...forValue, outputs: { name: { ...text, value: "[parameters('value')]" } } }), { value: "[format('spoke{0}', copyIndex())]" }, { copy: { name: 'spokes', count: 2 } }),
    copies: nested("[format('copy{0}', copyIndex())]", template([network("[format('{0}-copy', parameters('value'))]")], forValue), { value: "[reference(format('spokes[{0}]', copyIndex())).outputs.name.value]" },
      { copy: { name: 'copies', count: 2 }, dependsOn: ["[format('spokes[{0}]', copyIndex())]"] }) }),
  'a module in an existing resource group with a symbolic name': { ...forSubscription({ apps: { existing: true, ...newGroup('apps') }, module: nested('module', located, {}, { resourceGroup: 'apps' }) }), languageVersion: '2.0' },
  'a role for the subscription that a condition leaves out': template([settings, nested('module', { ...forSubscription([{ ...grant, condition: "[equals(parameters('value'), 'other')]" }]), ...forValue }, { value: output },
    { subscriptionId: own, location: 'westeurope', dependsOn: ['settings'] })]),
  'a role for the subscription': forSubscription([grant]),
  'listKeys() with a short name': template([storage('agreement01')], { outputs: { key: { type: 'securestring', value: "[listKeys('agreement01', '2023-05-01').keys[0].value]" } } }),
  'a nested template in the scope of its parent': template([nested('outer', template([storage("[variables('account')]")]), {}, {}, 'outer')], { variables: { account: 'agreement01' } }),
  'user functions': template([storage("[local.lower('AGREEMENT01')]")], { functions: [{ namespace: 'local', members: { lower: { parameters: [{ name: 'value', type: 'string' }], output: { type: 'string', value: "[toLower(parameters('value'))]" } } } }] }),
  'type definitions': symbolic({ account: storage("[parameters('account').name]") }, { definitions: { account: { type: 'object', properties: { name: text } } },
    parameters: { account: { $ref: '#/definitions/account', defaultValue: { name: 'agreement01' } } } }),
  'an existing resource and an indexed symbolic name': symbolic({ apps: { existing: true, ...storage('agreement00') }, ids: identity("[format('id{0}', copyIndex())]", { copy: { name: 'ids', count: 2 } }),
    tagged: network('tagged', { tags: { app: "[reference('ids[1]').clientId]", url: "[reference('apps').primaryEndpoints.blob]" }, dependsOn: ['ids'] }) }),
  'child resources inside their parent': template([resource('Microsoft.Network/virtualNetworks', '2023-09-01')('net', { properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] } },
    resources: [{ type: 'subnets', apiVersion: '2023-09-01', name: 'web', dependsOn: ['net'], properties: { addressPrefix: '10.0.1.0/24' } }] })]),
  'a role for a new identity': template([identity('worker'), { type: 'Microsoft.Authorization/roleAssignments', apiVersion: '2022-04-01', name: "[guid('worker')]", properties: { principalType: 'ServicePrincipal',
    principalId: "[reference('worker').principalId]", roleDefinitionId: "[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'acdd72a7-3385-48ef-bd42-f606fba81ae7')]" } }]),
  'location and tags of another resource': template([storage('agreement01'), network('follower', { location: "[reference('agreement01', '2023-05-01', 'full').location]", tags: `[createObject('url', ${blob.slice(1, -1)})]` })]),
  'a second write of a resource in a nested template': template([network('twice'), nested('update', template([network('twice', { tags: { stage: 'two' } })]), {}, { dependsOn: ['twice'] })]),
};

for (const [name, body] of Object.entries(accepted)) test(`validation and deployment accept ${name}`, async () => {
  const { call, both } = await fixture();
  const { location, sku, kind } = storage();
  await call('PUT', `${group}/providers/Microsoft.Storage/storageAccounts/agreement00?api-version=2023-05-01`, { location, sku, kind, properties: {} });
  const { validation, ok, failure } = await both(body);
  assert.equal(validation.status, 200, JSON.stringify(validation.body));
  assert.ok(ok, JSON.stringify(failure));
});

const refused = {
  'a resource that one template defines twice': [template([storage('agreement01'), storage('agreement01')]), 'InvalidTemplate'],
  'two modules with one name': [template([nested('same', template([])), nested('same', template([]))]), 'InvalidTemplate'],
  'a template without resources': [{ ...template([]), resources: undefined }, 'InvalidRequestContent'],
  'a module in a resource group that does not exist': [template([nested('module', template([storage('agreement01')]), {}, { resourceGroup: 'absent' })]), 'ResourceGroupNotFound'],
  'a module that lacks a parameter': [template([nested('module', tagged)]), 'InvalidTemplate'],
  'a module that lacks a parameter next to an unknown one': [template([storage('agreement01'),
    nested('module', template([], { parameters: { value: text, other: text } }), { value: blob })]), 'InvalidTemplate'],
  'a site without a plan': [template([site({ dependsOn: [], properties: {} })]), 'ValidationError'],
  'two modules with one name and one target': [template([nested('same', template([])), nested('same', template([]), {}, { scope: group })]), 'InvalidTemplate'],
  'the outer scope in languageVersion 2.0': [symbolic({ module: nested('module', template([]), {}, {}, 'outer') }), 'InvalidTemplate'],
  'an undefined parameter after a reference()': [template([storage('agreement01'), network('tagged', { tags: { url: `[toUpper(concat(${blob.slice(1, -1)}, parameters('absent')))]` } })]), 'InvalidTemplate'],
  'an undefined variable in a list that a reference() starts': [template([storage('agreement01'), network('tagged', { tags: { url: "[split(reference('agreement01').primaryEndpoints.blob, '/')[variables('absent')]]" } })]), 'InvalidTemplate'],
  'a condition that is not a boolean': [template([storage('agreement01', { condition: 'yes' })]), 'InvalidTemplate'],
};

for (const [name, [body, code]] of Object.entries(refused)) test(`validation and deployment refuse ${name}`, async () => {
  const { both } = await fixture();
  const result = await both(body), { error } = result.validation.body;
  assert.ok(result.validation.status >= 400 && result.validation.status < 500, JSON.stringify(result.validation.body));
  assert.equal(error.details?.[0]?.code ?? error.code, code);
  assert.equal(result.ok, false);
  assert.equal(result.code, code);
});

const early = {
  condition: network('early', { condition: "[equals(reference('settings').outputs.value.value, 'x')]" }), name: network(output),
  'copy count': network("[concat('early', copyIndex())]", { copy: { name: 'loop', count: `[length(${output.slice(1, -1)})]` } }), resourceGroup: nested('early', template([]), {}, { resourceGroup: output }),
};
for (const [field, body] of Object.entries(early)) test(`validation and deployment say that reference() is not allowed in the ${field}`, async () => {
  const { both } = await fixture(), { validation, code, failure } = await both(template([settings, body]));
  assert.equal(validation.status, 400);
  assert.equal(code, 'InvalidTemplate');
  for (const { message } of [validation.body.error, failure]) assert.match(message, new RegExp(`cannot use reference\\(\\) .* in its ${field}`));
});

test('a module of a languageVersion 2.0 template reads only its own parameters and variables', async () => {
  const { call, both } = await fixture(), tags = { parameter: "[parameters('value')]", variable: "[variables('value')]" };
  const module = nested('module', symbolic({ tagged: network('tagged', { tags }) }, { parameters: { value: text }, variables: { value: 'inner' } }), { value: 'inner' });
  delete module.properties.expressionEvaluationOptions;
  const { validation, ok } = await both(symbolic({ module }, { parameters: { value: { ...text, defaultValue: 'outer' } }, variables: { value: 'outer' } }));
  assert.equal(validation.status, 200);
  assert.ok(ok);
  assert.deepEqual((await call('GET', `${group}/providers/Microsoft.Network/networkSecurityGroups/tagged?api-version=2023-09-01`)).body.tags, { parameter: 'inner', variable: 'inner' });
  const { resources: { tagged } } = module.properties.template;
  module.properties.template = symbolic({ tagged });
  const undeclared = await both(symbolic({ module: { ...module, properties: { ...module.properties, parameters: {} } } }, { parameters: { value: { ...text, defaultValue: 'outer' } }, variables: { value: 'outer' } }));
  assert.deepEqual([undeclared.validation.status, undeclared.code], [400, 'InvalidTemplate']);
});

const link = { uri: 'https://example.invalid/file.json' }, linked = properties => ({ ...nested('linked', template([])), properties: { mode: 'Incremental', ...properties } });
const waiting = body => nested('waiting', template([body], { parameters: { value: text } }), { value: blob }, { dependsOn: ['agreement01'] });
const notHere = {
  'another subscription': nested('away', template([]), {}, { subscriptionId: foreign, location: 'westeurope' }), 'a group of another subscription': nested('away', template([]), {}, { subscriptionId: foreign, resourceGroup: 'apps' }),
  'a management group': nested('away', template([]), {}, { scope: "[format('Microsoft.Management/managementGroups/{0}', 'one')]", location: 'westeurope' }), 'the tenant': nested('away', template([]), {}, { scope: '/', location: 'westeurope' }),
  'another subscription inside a skipped module': waiting(nested('away', template([]), {}, { subscriptionId: foreign, resourceGroup: 'apps' })),
  'a template link': linked({ templateLink: link }), 'a parameters link': linked({ template: template([]), parametersLink: link }), 'a template link inside a skipped module': waiting(linked({ templateLink: link })),
  'a resource of a group for the subscription': nested('away', forSubscription([network('misplaced')]), {}, { subscriptionId: own, location: 'westeurope', dependsOn: ['agreement01'] }),
  'a resource of a group for the subscription inside a skipped module': waiting(nested('away', forSubscription([network('misplaced')]), {}, { subscriptionId: own, location: 'westeurope' })),
  'Complete mode inside a skipped module': waiting(linked({ mode: 'Complete', template: template([]) })),
};
for (const [name, body] of Object.entries(notHere)) test(`validation and deployment answer 501 for a module with ${name} and write nothing`, async () => {
  const { call, both } = await fixture(), { validation, failure } = await both(template([storage('agreement01'), body]));
  assert.equal(validation.status, 501);
  assert.match(failure.code, /^GlobalStack/);
  assert.equal(validation.body.error.message, failure.message);
  assert.deepEqual((await call('GET', `${group}/resources?api-version=2021-04-01`)).body.value, []);
});

const elsewhere = scope => `${subscription}/resourceGroups/${scope}`, inGroup = resourceGroup => ({ resourceGroup });
const seen = { group: '[resourceGroup().name]', location: '[resourceGroup().location]', id: "[resourceId('Microsoft.Network/networkSecurityGroups', 'x')]" };
const seenFrom = (name, location) => ({ group: name, location, id: `${elsewhere(name)}/providers/Microsoft.Network/networkSecurityGroups/x` });
// The name shows what validation saw. The dependency has the ID that the same functions give.
const witness = template([network("[concat('in-', resourceGroup().name)]", { tags: seen, dependsOn: ["[resourceId('Microsoft.Network/networkSecurityGroups', 'first')]"] }), network('first')]);
const fromApps = seenFrom('apps', 'westeurope'), fromOther = seenFrom('other', 'northeurope');
const scopes = {
  'an outer template sees the group of its parent': [nested('one', witness, {}, inGroup('other'), 'outer'), 'other', fromApps],
  'an outer template inside an outer one sees the group of the outermost': [nested('one', template([nested('two', witness, {}, inGroup('third'), 'outer')]), {}, inGroup('other'), 'outer'), 'third', fromApps],
  'an outer template inside an inner one sees the target of the inner one': [nested('one', template([nested('two', witness, {}, inGroup('third'), 'outer')]), {}, inGroup('other')), 'third', fromOther],
  'an outer template without a group is written where its parent is': [nested('one', template([nested('two', witness, {}, {}, 'outer')]), {}, inGroup('other'), 'outer'), 'other', fromApps],
};
for (const [name, [module, target, tags]] of Object.entries(scopes)) test(name, async () => {
  const { call, both } = await fixture();
  for (const [other, location] of [['other', 'northeurope'], ['third', 'eastus']]) await call('PUT', elsewhere(other) + version, { location });
  if (module.properties.expressionEvaluationOptions.scope === 'outer') delete module.properties.expressionEvaluationOptions;
  const { validation, properties, failure } = await both(template([module]));
  const ids = ['first', `in-${tags.group}`].map(each => `${elsewhere(target)}/providers/Microsoft.Network/networkSecurityGroups/${each}`);
  assert.deepEqual(validation.body.properties?.validatedResources.map(({ id }) => id), ids, JSON.stringify(validation.body));
  assert.deepEqual(properties?.outputResources?.map(({ id }) => id), ids, JSON.stringify(failure));
  assert.deepEqual((await call('GET', `${ids[1]}?api-version=2023-09-01`)).body.tags, tags);
});

test('an outer template that waits for a reference() and its modules see the group of the parent', async () => {
  const { call, both } = await fixture();
  await call('PUT', elsewhere('other') + version, { location: 'northeurope' });
  const inside = nested('inside', template([network('first')]), {}, {}, 'outer');
  const waits = template([network('last', { tags: seen, dependsOn: ["[resourceId('Microsoft.Resources/deployments', 'inside')]", "[resourceId('Microsoft.Network/networkSecurityGroups', 'skipped')]"] }), inside, network('skipped', { condition: false })], forValue);
  const { ok, properties, failure } = await both(template([storage('agreement01'), nested('waiting', waits, { value: blob }, { ...inGroup('other'), dependsOn: ['agreement01'] }, 'outer')]));
  assert.ok(ok, JSON.stringify(failure));
  assert.deepEqual(properties.outputResources.map(({ id }) => id.split('/').at(-1)), ['agreement01', 'first', 'last']);
  assert.deepEqual((await call('GET', `${elsewhere('other')}/providers/Microsoft.Network/networkSecurityGroups/last?api-version=2023-09-01`)).body.tags, fromApps);
});

test('resourceGroup() is refused where there is no resource group, before anything is written', async () => {
  const { call, both } = await fixture(), first = newGroup('fresh');
  const uses = value => template([], { outputs: { value: { ...text, value } } });
  const chosen = condition => `[if(${condition}, resourceGroup().name, 'none')]`, afterReference = `[concat(${output.slice(1, -1)}, resourceGroup().name)]`;
  for (const value of ['[resourceGroup().name]', '[resourceGroup().id]', '[resourceGroup().location]', "[uniqueString(resourceGroup().id)]", chosen('true()'), afterReference]) {
    const before = nested('settings', uses('x'), {}, inGroup('apps'));
    for (const body of [{ ...forSubscription([first, before]), outputs: uses(value).outputs },
      forSubscription([first, before, nested('module', uses(value), {}, { ...inGroup('apps'), dependsOn: ['settings'] }, 'outer')])]) {
      const { validation, code, failure } = await both(body);
      assert.deepEqual([validation.status, validation.body.error?.code, code], [400, 'InvalidTemplate', 'InvalidTemplate'], value);
      assert.equal(failure.message, validation.body.error.message);
      assert.match(failure.message, /'inner', or use subscription\(\)/);
      assert.equal((await call('GET', elsewhere('fresh') + version)).status, 404);
    }
  }
  const skipped = nested('skipped', uses('[resourceGroup().name]'), {}, { ...inGroup('apps'), condition: false }, 'outer');
  for (const module of [nested('module', uses(chosen('false()')), {}, inGroup('apps'), 'outer'), skipped, nested('module', uses('[resourceGroup().location]'), {}, inGroup('apps'))]) {
    const { validation, ok, failure } = await both(forSubscription([module]));
    assert.deepEqual([validation.status, ok], [200, true], JSON.stringify(failure));
  }
});

test('the full ID of a deployment reads only that deployment, and its name reads the one in the template', async () => {
  const { call, both } = await fixture(), valued = value => template([], { outputs: { value: { ...text, value } } });
  await call('PUT', elsewhere('other') + version, { location: 'northeurope' });
  const byId = "[reference(resourceId('Microsoft.Resources/deployments', 'settings'), '2022-09-01').outputs.value.value]";
  const reads = template([nested('settings', valued('other'), {}, inGroup('other'))], { outputs: { id: { ...text, value: byId }, name: { ...text, value: output } } });
  const absent = await both(reads);
  assert.equal(absent.code, 'ResourceNotFound');
  assert.ok((await both(valued('apps'), {}, 'settings')).ok);
  const { properties, failure } = await both(reads);
  assert.deepEqual([properties?.outputs?.id.value, properties?.outputs?.name.value], ['apps', 'other'], JSON.stringify(failure));
});

test('validation and deployment refuse the outer scope inside a skipped languageVersion 2.0 module before anything is written', async () => {
  const { call, both } = await fixture(), inner = symbolic({ module: nested('module', template([]), {}, {}, 'outer') }, forValue);
  const { validation, code } = await both(template([storage('agreement01'), nested('waiting', inner, { value: blob }, { dependsOn: ['agreement01'] })]));
  assert.deepEqual([validation.status, validation.body.error.code, code], [400, 'InvalidTemplate', 'InvalidTemplate']);
  assert.deepEqual((await call('GET', `${group}/resources?api-version=2021-04-01`)).body.value, []);
});

test('a subscription deployment refuses a resource of a group and writes a lock', async () => {
  const { both } = await fixture(), lock = { type: 'Microsoft.Authorization/locks', apiVersion: '2020-05-01', name: 'keep', properties: { level: 'CanNotDelete' } };
  const refusal = await both(forSubscription([network('misplaced')])), written = await both(forSubscription([lock]));
  assert.deepEqual([refusal.validation.status, refusal.validation.body.error.code, refusal.code], [501, ...Array(2).fill('GlobalStackUnsupportedResourceScope')]);
  assert.deepEqual([written.validation.status, written.ok], [200, true]);
  assert.deepEqual(written.validation.body.properties.validatedResources, [{ id: `${subscription}/providers/Microsoft.Authorization/locks/keep` }]);
  assert.deepEqual(written.properties.outputResources, written.validation.body.properties.validatedResources);
});

test('validation and deployment answer 501 for a link in the request', async () => {
  const { call } = await fixture(), path = `${group}/providers/Microsoft.Resources/deployments/linked`;
  for (const properties of [{ templateLink: link }, { template: template([]), parametersLink: link }]) {
    const body = { properties: { mode: 'Incremental', ...properties } }, answers = [await call('POST', `${path}/validate${version}`, body), await call('PUT', path + version, body)];
    assert.deepEqual(answers.map(({ status, body: { error } }) => [status, error.message]), Array(2).fill([501, answers[0].body.error.message]));
  }
});

// Each of these holds a value that only the deployment knows, in a field that a provider rule reads.
const unknown = {
  location: storage('agreement02', { location: output }), sku: storage('agreement02', { sku: { name: output } }), kind: storage('agreement02', { kind: output }), 'plan sku': plan({ sku: { name: output } }),
  'address space': resource('Microsoft.Network/virtualNetworks', '2023-09-01')('net', { properties: { addressSpace: { addressPrefixes: [output] } } }),
  'lock level': { type: 'Microsoft.Authorization/locks', apiVersion: '2020-05-01', name: 'lock', properties: { level: output } },
  'vault sku': resource('Microsoft.KeyVault/vaults', '2023-07-01')('agreement-vault', { properties: { tenantId: foreign, sku: { family: 'A', name: output }, accessPolicies: [] } }),
};
for (const [name, body] of Object.entries(unknown)) test(`validation leaves an unknown ${name} to the deployment and still refuses a wrong one`, async () => {
  const { both } = await fixture();
  const { validation, ok } = await both(template([settings, body]));
  assert.equal(validation.status, 200, JSON.stringify(validation.body));
  assert.equal(ok, false);
  const literal = JSON.parse(JSON.stringify(body).replace(output, '?'));
  assert.ok((await both(template([settings, literal]))).validation.status >= 400);
});

for (const [field, change, code] of [['wrong name', { name: 'A_!' }, 'AccountNameInvalid'], ['missing location', { location: undefined }, 'LocationRequired']]) {
  test(`validation and deployment refuse a ${field} next to an unknown value`, async () => {
    const { both } = await fixture(), kinds = nested('settings', template([], { outputs: { value: { ...text, value: 'StorageV2' } } }));
    const result = await both(template([kinds, storage('agreement02', { kind: output, ...change })]));
    assert.deepEqual([result.validation.status, result.validation.body.error.details[0].code, result.ok, result.code], [400, code, false, code]);
  });
}

test('validation and deployment both name a child type that is not emulated', async () => {
  const { both } = await fixture();
  const { validation, code } = await both(template([{ type: 'Microsoft.KeyVault/vaults/accessPolicies', apiVersion: '2023-07-01', name: 'agreement-vault/add', properties: { accessPolicies: [] } }]));
  assert.equal(validation.status, 501);
  assert.equal(validation.body.error.code, 'GlobalStackValidationNotImplemented');
  assert.equal(code, 'GlobalStackResourceTypeNotEmulated');
});

test('validation says that it skipped a module whose parameter reads a new resource', async () => {
  const { both } = await fixture();
  const module = value => template([storage('agreement01'), nested('module', tagged, { value }, { dependsOn: ['agreement01'] })]);
  const skipped = await both(module(blob)), checked = await both(module('fixed'));
  assert.ok(skipped.ok && checked.ok);
  const { diagnostics, validatedResources } = skipped.validation.body.properties;
  assert.deepEqual(diagnostics.map(({ code, level }) => [code, level]), [['NestedDeploymentShortCircuited', 'Warning']]);
  assert.equal(validatedResources.length, 1);
  assert.equal(checked.validation.body.properties.diagnostics, undefined);
  assert.equal(checked.validation.body.properties.validatedResources.length, 2);
});

test('validation takes a parameter from Key Vault and does not return the secret', async () => {
  const { call, keyVaultRouter, both } = await fixture(), value = randomUUID(), id = `${group}/providers/Microsoft.KeyVault/vaults/agreement-vault`;
  await call('PUT', `${id}?api-version=2023-07-01`, { location: 'westeurope', properties: { tenantId: randomUUID(), sku: { family: 'A', name: 'standard' }, accessPolicies: [], enabledForTemplateDeployment: true } });
  keyVaultRouter.registerVault({ vaultName: 'agreement-vault' });
  keyVaultRouter.setSecret({ vaultName: 'agreement-vault', secretName: 'password', value });
  const reference = secretName => ({ value: { reference: { keyVault: { id }, secretName } } });
  const found = await both(tagged, reference('password'));
  assert.equal(found.validation.status, 200, JSON.stringify(found.validation.body));
  assert.ok(found.ok);
  assert.deepEqual(found.validation.body.properties.parameters.value.reference, reference('password').value.reference);
  assert.ok(!JSON.stringify(found.validation.body).includes(value));
  const missing = await both(tagged, reference('absent'));
  assert.equal(missing.validation.status, 501);
  assert.equal(missing.ok, false);
});

const id = number => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const names = first => ({ roleAssignmentNames: Array.from({ length: 8 }, (_, index) => id(first + index)) });
const image = 'gsdoc1images.azurecr.io/app:1';
const values = {
  serviceName: 'gsdoc1', location: 'westeurope', runId: 'local', tenantId: id(9), entraTenantId: id(9), apiAudience: 'api://apps', administratorObjectId: id(1), administratorName: 'admins',
  publisherPrincipalId: id(1), operatorPrincipalId: id(1), pilotPrincipalId: id(1), dbAdminPrincipalId: id(3), processorPrincipalId: id(4), copilotPrincipalId: id(5), allowedClientId: id(6), allowedPrincipalId: id(7),
  scannerAudience: id(8), accountName: 'gsdoc1docs', workerName: 'gsdoc1-worker', workerIdentityName: 'gsdoc1-worker', ingressIdentityName: 'gsdoc1-ingress', ingressName: 'gsdoc1-ingress', scannerName: 'gsdoc1-scanner',
  topicName: 'gsdoc1-documents', namespaceName: 'gsdoc1-failures', storageAccountName: 'gsdoc1docs', imageReference: image, agentImage: image, functionsImage: image, processorImage: image, copilotImage: image,
  registryHost: 'gsdoc1images.azurecr.io', registryName: 'gsdoc1images', applicationSettings: [{ name: 'A', value: 'b' }], principalMap: '{}', allowedValue: 'one', deniedValue: 'two', stubControlKey: 'local', partnerApiKey: 'local',
  openaiAccountName: 'gsmodels', environmentId: `${group}/providers/Microsoft.App/managedEnvironments/gsdoc1-scanner`,
  teams: [{ name: 'alpha', principalId: id(1), tokensPerMinute: 1000, tokenQuota: 100000, tokenQuotaPeriod: 'Daily', hourlyTokenQuota: 10000, models: ['chat'] }],
};
// Each list is deployed in its order, because later templates read what earlier ones made.
const scenarios = {
  document: [['document-egress-network'], ['worker-host', names(100)], ['document-search-identities'], ['document-ingress-identity'], ['document-key-vault', { roleAssignmentName: id(110) }], ['scanner-host', names(120)],
    ['document-postgres'], ['document-postgres-roles'], ['document-data', names(130)], ['document-search', names(140)], ['document-failures', names(150)], ['document-failure-observer', { operatorRoleAssignmentName: id(160) }],
    ['document-ingress-registry-grant', { roleAssignmentName: id(161) }], ['document-ingress-storage-grant', { roleAssignmentName: id(162) }], ['scanner-app'], ['scanner-auth'], ['worker-app'],
    ['document-ingress-app'], ['document-ingress-auth']],
  'ai-gateway': [['models-local'], ['foundation'], ['main', { privateNetworking: false }], ['main', { privateNetworking: true }], ['probe-job']],
  financial: [['models'], ['foundation'], ['main'], ['probe-job']],
  insights: [['../../financial-infra/compiled/models', { accountName: 'gsmodels' }], ['foundation'], ['main', { privateNetworking: false }], ['main', { privateNetworking: true }], ['probe-job']],
  'support-agent': [['../../financial-infra/compiled/models', { accountName: 'gsmodels' }], ['foundation'], ['main', { privateNetworking: false }], ['main', { privateNetworking: true }], ['probe-job']],
};

for (const [scenario, steps] of Object.entries(scenarios)) test(`validation accepts the ${scenario} templates that deploy`, async () => {
  const { both } = await fixture();
  let outputs = {};
  for (const [file, own = {}] of steps) {
    const body = JSON.parse(readFileSync(new URL(`../../../experiments/production-scenarios/${scenario}-infra/compiled/${file}.json`, import.meta.url)));
    const given = { ...values, ...(outputs.registryName ? { registryName: outputs.registryName } : {}), ...own };
    const parameters = Object.fromEntries(Object.entries(body.parameters ?? {}).filter(([name, { defaultValue }]) => Object.hasOwn(own, name) || (defaultValue === undefined && Object.hasOwn(given, name)))
      .map(([name]) => [name, { value: given[name] }]));
    const { validation, ok, failure, properties } = await both(body, parameters, file.split('/').at(-1));
    assert.ok(ok, `${file} ${JSON.stringify(failure)}`);
    assert.equal(validation.status, 200, `${file} ${JSON.stringify(validation.body)}`);
    outputs = { ...outputs, ...Object.fromEntries(Object.entries(properties.outputs ?? {}).map(([name, { value }]) => [name, value])) };
  }
});
