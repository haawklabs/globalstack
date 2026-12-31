import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const { location, deployments: [broken, corrected] } = JSON.parse(readFileSync(new URL('../../../fixtures/azure-scenario-captures/deployment-failed-steps.json', import.meta.url), 'utf8'));
const subscription = '/subscriptions/00000000-0000-0000-0000-000000000000';
const groupId = name => `${subscription}/resourceGroups/${name}`;
const group = groupId('rg-ledger'), shared = groupId('rg-shared');
const deployment = `${group}/providers/Microsoft.Resources/deployments/steps`;
const versions = { 'Microsoft.Resources': '2022-09-01', 'Microsoft.ManagedIdentity': '2023-01-31', 'Microsoft.Storage': '2023-05-01', 'Microsoft.Authorization': '2022-04-01', 'Microsoft.Network': '2024-05-01' };
const versionOf = type => /privateDnsZones(\/|$)/.test(type) ? '2020-06-01' : versions[type.split('/')[0]];
const network = (name, at = group) => `${at}/providers/Microsoft.Network/${name}`;
const identity = (name, at = group) => `${at}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${name}`;
const securityGroup = name => network(`networkSecurityGroups/${name}`);
const linkBody = (id, more) => ({ location: 'global', properties: { registrationEnabled: false, virtualNetwork: { id } }, ...more });

const resource = (type, name, body, dependsOn = []) => ({ type, apiVersion: versionOf(type), name, dependsOn, ...body });
const good = (name, dependsOn, more) => resource('Microsoft.ManagedIdentity/userAssignedIdentities', name, { location: 'eastus', ...more }, dependsOn);
// It passes every check before the first write and fails when it is written, because its subnet does not exist.
const bad = (name, dependsOn, more) => resource('Microsoft.Network/privateEndpoints', name, { location: 'eastus',
  properties: { subnet: { id: network('virtualNetworks/none/subnets/none') }, privateLinkServiceConnections: [] }, ...more }, dependsOn);
const nested = (name, resources, dependsOn = [], more) => ({ type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name, dependsOn, ...more,
  properties: { mode: 'Incremental', template: { resources }, ...more?.properties } });

async function fixture(t, { provisioningFault } = {}) {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  if (provisioningFault) server.prependListener('request', request => { request.provisioningFault = provisioningFault; });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  async function call(method, path, body, version = null) {
    const type = path.includes('/providers/') ? path.split('/providers/').at(-1) : 'Microsoft.Resources';
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=${version ?? versionOf(type)}`, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  const put = async (path, body) => {
    const result = await call('PUT', path, body);
    assert.ok(result.status < 300, `${path}: ${result.status} ${JSON.stringify(result.body)}`);
    return result.body;
  };
  for (const id of [group, shared]) await put(id, { location: 'eastus' });
  const deploy = (resources, { at = deployment, ...properties } = {}) => call('PUT', at,
    { location: 'eastus', properties: { mode: 'Incremental', template: { ...(Array.isArray(resources) ? {} : { languageVersion: '2.0' }), resources }, ...properties } });
  /** Deploys, expects `Failed`, and gives the names of the error details and the state of each operation by resource name. */
  async function failing(resources, options) {
    const answer = await deploy(resources, options);
    assert.ok([200, 201].includes(answer.status), JSON.stringify(answer.body));
    const at = options?.at ?? deployment;
    const record = (await call('GET', at)).body.properties;
    assert.equal(record.provisioningState, 'Failed');
    assert.equal(record.error.code, 'DeploymentFailed');
    assert.equal(record.outputs, undefined);
    const operations = (await call('GET', `${at}/operations`)).body.value.map(each => each.properties);
    return { record, operations, states: Object.fromEntries(operations.map(each => [each.targetResource.resourceName, each.provisioningState])) };
  }
  return { store, call, put, deploy, failing };
}

/** The first read that does not show the resource as being deleted. */
async function afterDelete(call, path) {
  for (const end = Date.now() + 10_000; ;) {
    const answer = await call('GET', path);
    if (answer.body.properties?.provisioningState !== 'Deleting') return answer;
    assert.ok(Date.now() < end, `${path} is still being deleted: ${JSON.stringify(answer)}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

/** The private storage template of the recording, with or without its defects. */
function recordedTemplate(range, linked) {
  const account = 'stledgerdata01', zone = 'privatelink.blob.core.windows.net', role = '00000000-0000-0000-0000-000000000201';
  const accountId = `${group}/providers/Microsoft.Storage/storageAccounts/${account}`, subnet = network('virtualNetworks/vnet-ledger/subnets/endpoints');
  const zoneId = network(`privateDnsZones/${zone}`), endpoint = network('privateEndpoints/pe-ledger-blob');
  return [
    resource('Microsoft.Storage/storageAccounts', account, { location, kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} }),
    resource('Microsoft.Storage/storageAccounts/blobServices/containers', `${account}/default/ledger-records`, { properties: { publicAccess: 'None' } }, [accountId]),
    resource('Microsoft.Network/privateDnsZones', zone, { location: 'global', properties: {} }),
    resource('Microsoft.Network/virtualNetworks/subnets', 'vnet-ledger/endpoints', { properties: { addressPrefix: range } }),
    resource('Microsoft.Network/privateDnsZones/virtualNetworkLinks', `${zone}/link-ledger`, linkBody(linked), [zoneId]),
    resource('Microsoft.Network/privateEndpoints', 'pe-ledger-blob', { location, properties: { subnet: { id: subnet },
      privateLinkServiceConnections: [{ name: 'blob', properties: { privateLinkServiceId: accountId, groupIds: ['blob'] } }] } }, [accountId, subnet]),
    resource('Microsoft.Network/privateEndpoints/privateDnsZoneGroups', 'pe-ledger-blob/default',
      { properties: { privateDnsZoneConfigs: [{ name: 'blob', properties: { privateDnsZoneId: zoneId } }] } }, [endpoint, zoneId]),
    resource('Microsoft.Authorization/roleAssignments', role, { scope: `Microsoft.Storage/storageAccounts/${account}`, properties: {
      roleDefinitionId: `${subscription}/providers/Microsoft.Authorization/roleDefinitions/2a2b9908-6ea1-4ae2-8e65-a410df84e7d1`,
      principalId: '00000000-0000-0000-0000-000000000101', principalType: 'ServicePrincipal' } }, [accountId]),
  ];
}

test('the recorded deployments leave the operations and errors that Azure left', async t => {
  const { call, put, deploy, failing } = await fixture(t);
  const space = (prefix, subnets) => ({ location, properties: { addressSpace: { addressPrefixes: [prefix] }, subnets } });
  const own = await put(network('virtualNetworks/vnet-ledger'), space('10.20.0.0/16', [{ name: 'workload', properties: { addressPrefix: '10.20.1.0/24' } }]));
  const hub = await put(network('virtualNetworks/vnet-hub', shared), space('10.0.0.0/16'));
  const link = network('privateDnsZones/privatelink.blob.core.windows.net/virtualNetworkLinks/link-ledger');
  // The emulator words the refusal of the subnet otherwise.
  const plain = ({ code, message, target }) => code === 'NetcfgSubnetRangesOverlap' ? { code } : { code, message, ...(target ? { target } : {}) };
  const outcome = operations => Object.fromEntries(operations.map(({ type, state, statusCode, statusMessage }) => [type, state === 'Failed'
    ? [statusCode, statusMessage.status, plain(statusMessage.error)] : state]));
  const compare = ({ record, operations }, recorded) => {
    assert.deepEqual(outcome(operations.map(each => ({ ...each, type: each.targetResource.resourceType, state: each.provisioningState }))), outcome(recorded.operations));
    assert.deepEqual(record.error.details.map(plain), recorded.error.details.map(each => plain({ ...each, target: each.target?.replace('<link>', link) })));
  };

  compare(await failing(recordedTemplate('10.20.1.0/24', hub.id)), broken);
  compare(await failing(recordedTemplate('10.20.2.0/24', own.id)), corrected);
  assert.equal((await call('GET', link)).body.properties.virtualNetwork.id, hub.id);

  // Not recorded: the same template after the link was deleted.
  assert.ok((await call('DELETE', link)).status < 300);
  assert.equal((await afterDelete(call, link)).status, 404);
  assert.equal((await deploy(recordedTemplate('10.20.2.0/24', own.id))).body.properties.provisioningState, 'Succeeded');
  assert.equal((await call('GET', link)).body.properties.virtualNetwork.id, own.id);
});

test('a link keeps its network, and everything else about it can change', async t => {
  const { call, put, failing } = await fixture(t);
  const ids = {};
  for (const name of ['one', 'two']) ids[name] = (await put(network(`virtualNetworks/${name}`), { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] } } })).id;
  await put(network('privateDnsZones/steps.example'), { location: 'global' });
  const link = network('privateDnsZones/steps.example/virtualNetworkLinks/net');
  await put(link, linkBody(ids.one));
  const before = (await call('GET', link)).body;

  const direct = await call('PUT', link, linkBody(ids.two, { tags: { changed: 'yes' } }));
  assert.equal(direct.status, 202);
  const { states } = await failing([resource('Microsoft.Network/privateDnsZones/virtualNetworkLinks', 'steps.example/net', linkBody(ids.two)), good('beside')]);
  assert.deepEqual(states, { 'steps.example/net': 'Failed', beside: 'Succeeded' });
  assert.deepEqual((await call('GET', link)).body, before);

  await put(link, linkBody(ids.one));
  const changed = linkBody(ids.one.toUpperCase(), { tags: { changed: 'yes' } });
  changed.properties.registrationEnabled = true;
  await put(link, changed);
  const after = (await call('GET', link)).body;
  assert.deepEqual([after.tags, after.properties.registrationEnabled], [{ changed: 'yes' }, true]);
});

test('steps that become ready after a failure run, and what depends on it has no operation', async t => {
  const { call, deploy, failing } = await fixture(t);
  const resources = [bad('first-bad'), good('waits', ['first-bad']), good('waits-longer', ['waits']), good('waits-for-both', ['chain-1', 'waits']),
    good('chain-1'), good('chain-2', ['chain-1']), bad('second-bad', ['chain-2']), good('chain-3', ['chain-2']), good('after-second', ['second-bad'])];
  const { record, states } = await failing(resources);
  assert.deepEqual(states, { 'first-bad': 'Failed', 'chain-1': 'Succeeded', 'chain-2': 'Succeeded', 'second-bad': 'Failed', 'chain-3': 'Succeeded' });
  assert.equal(record.error.details.length, 1);
  assert.match(record.error.details[0].message, /privateEndpoints\/first-bad/);
  assert.deepEqual(record.outputResources.map(each => each.id), ['chain-1', 'chain-2', 'chain-3'].map(name => identity(name)));
  for (const name of ['waits', 'waits-longer', 'waits-for-both', 'after-second']) assert.equal((await call('GET', identity(name))).status, 404, name);

  const repaired = resources.map(each => each.name.endsWith('-bad') ? good(each.name, each.dependsOn) : each);
  assert.equal((await deploy(repaired)).body.properties.provisioningState, 'Succeeded');
  assert.equal((await call('GET', `${deployment}/operations`)).body.value.length, resources.length);
});

test('a step that reads or belongs to something that failed does not run', async t => {
  const { failing } = await fixture(t);
  const zone = { location: 'global', properties: {} };
  const { states, record } = await failing([bad('bad'),
    good('reads-by-name', [], { tags: { seen: "[reference('bad').provisioningState]" } }),
    good('reads-by-id', [], { tags: { seen: `[reference('${network('privateEndpoints/bad')}', '2024-05-01').provisioningState]` } }),
    resource('Microsoft.Network/privateEndpoints/privateDnsZoneGroups', 'bad/default', { properties: { privateDnsZoneConfigs: [] } }),
    resource('Microsoft.Network/privateDnsZones', 'steps.example', zone)]);
  // An ID is no dependency, so this step runs and finds nothing to read.
  assert.deepEqual(states, { bad: 'Failed', 'reads-by-id': 'Failed', 'steps.example': 'Succeeded' });
  assert.match(record.error.details[0].message, /privateEndpoints\/bad/);

});

test('a nested deployment fails as a whole for what depends on it, and by step inside', async t => {
  const { call, failing } = await fixture(t);
  // Parameters that read a resource are resolved, and the template expanded, when the deployment is reached.
  const late = { properties: { template: { parameters: { id: { type: 'string' } }, resources: [bad('late-bad'), good('late-inside'), good('late-waits', ['late-bad'])] },
    parameters: { id: { value: `[reference('${identity('before')}', '2023-01-31').principalId]` } } } };
  const { states } = await failing([
    good('before'),
    nested('module', [bad('bad'), good('inside'), good('inside-waits', ['bad'])]),
    nested('late', [], ['before'], late),
    good('after-module', ['module']), good('after-late', ['late']),
    nested('blocked', [good('in-blocked')], ['module']), nested('independent', [good('in-independent')], ['before']),
  ]);
  assert.deepEqual(states, { before: 'Succeeded', bad: 'Failed', inside: 'Succeeded', 'late-bad': 'Failed', 'late-inside': 'Succeeded', 'in-independent': 'Succeeded' });
  assert.equal((await call('GET', identity('after-module'))).status, 404);
});

test('what goes into a resource group that failed does not run', async t => {
  const { call, failing } = await fixture(t);
  const at = `${subscription}/providers/Microsoft.Resources/deployments/groups`;
  const makeGroup = (name, location, dependsOn) => ({ type: 'Microsoft.Resources/resourceGroups', apiVersion: '2022-09-01', name, location, dependsOn });
  // The group exists in another location, so it cannot be written.
  const { states } = await failing([makeGroup('rg-shared', 'westus2'), makeGroup('rg-new', 'eastus'), makeGroup('rg-waits', 'eastus', ['rg-shared']),
    nested('in-shared', [good('shared-one')], [], { resourceGroup: 'rg-shared' }), nested('in-new', [good('new-one')], ['rg-new'], { resourceGroup: 'rg-new' }),
    nested('waits', [good('waits-one')], [shared], { resourceGroup: 'rg-new' })], { at });
  assert.deepEqual(states, { 'rg-shared': 'Failed', 'rg-new': 'Succeeded', 'new-one': 'Succeeded' });
  assert.equal((await call('GET', groupId('rg-waits'))).status, 404);
});

test('what goes into a resource group waits for it, also when another group asks for it first', async t => {
  const { call, failing, deploy } = await fixture(t);
  const at = `${subscription}/providers/Microsoft.Resources/deployments/groups`;
  const makeGroup = (name, location, dependsOn) => ({ type: 'Microsoft.Resources/resourceGroups', apiVersion: '2022-09-01', name, location, dependsOn });
  const inside = resourceGroup => nested('module', [good('inside')], [], { resourceGroup });
  const { states } = await failing([makeGroup('rg-first', 'eastus', ['module']), makeGroup('rg-shared', 'westus2'), inside('rg-shared')], { at });
  assert.deepEqual(states, { 'rg-shared': 'Failed' });
  assert.deepEqual([(await call('GET', identity('inside', shared))).status, (await call('GET', groupId('rg-first'))).status], [404, 404]);

  const order = async resources => {
    const { body } = await deploy(resources, { at });
    assert.equal(body.properties?.provisioningState, 'Succeeded', JSON.stringify(body));
    return body.properties.outputResources.map(each => each.id.split('/').at(-1));
  };
  assert.deepEqual(await order([makeGroup('rg-first', 'eastus', ['module']), makeGroup('rg-new', 'eastus'), inside('rg-new')]), ['rg-new', 'inside', 'rg-first']);

  // A group does not wait for what goes into it, directly or through others, whether it exists or not.
  for (const name of ['rg-shared', 'rg-newer']) {
    const module = nested('module', [good('inside')], [], { resourceGroup: name });
    const orders = [await order([makeGroup(name, 'eastus', ['module']), module])];
    if (name === 'rg-newer') await call('DELETE', groupId(name));
    orders.push(await order([makeGroup(name, 'eastus', ['rg-first']), makeGroup('rg-first', 'eastus', ['module']), module]));
    if (name === 'rg-newer') await call('DELETE', groupId(name));
    orders.push(await order([makeGroup(name, 'eastus', ['module']), { ...module, dependsOn: [name] }]));
    assert.deepEqual(orders, [[name, 'inside'], [name, 'inside', 'rg-first'], [name, 'inside']]);
  }
  assert.deepEqual(await order([makeGroup('rg-shared', 'eastus', ['into-ledger']), makeGroup('rg-ledger', 'eastus', ['module']), inside('rg-shared'),
    nested('into-ledger', [good('other')], [], { resourceGroup: 'rg-ledger' })]), ['rg-shared', 'inside', 'rg-ledger', 'other']);

  assert.deepEqual(await order([makeGroup('rg-shared', 'eastus', ['module']), nested('module', [], ['rg-shared'], { resourceGroup: 'rg-shared' })]), ['rg-shared']);

  // Groups that wait for each other are refused like any other circle.
  const circle = await deploy([makeGroup('rg-first', 'eastus', ['rg-shared']), makeGroup('rg-shared', 'eastus', ['rg-first'])], { at });
  assert.equal(circle.status, 400);
  assert.match(circle.body.error.message, /Circular/);
});

test('one failed copy blocks what depends on the loop and not the other copies', async t => {
  const { failing } = await fixture(t);
  // The second copy names a location the type is not offered in.
  const loop = { ...good("[concat('copy-', copyIndex())]", [], { location: "[if(equals(copyIndex(), 1), 'nowhere', 'eastus')]" }), copy: { name: 'copies', count: 3 } };
  const { states } = await failing([loop, good('after-loop', ['copies']), good('beside')]);
  assert.deepEqual(states, { 'copy-0': 'Succeeded', 'copy-1': 'Failed', 'copy-2': 'Succeeded', beside: 'Succeeded' });
});

test('a dependency whose condition is false holds nothing back after a failure', async t => {
  const { failing } = await fixture(t);
  const { states } = await failing([bad('bad'), good('off', ['bad'], { condition: false }), good('after-off', ['off'])]);
  assert.deepEqual(states, { bad: 'Failed', 'after-off': 'Succeeded' });
});

test('Complete mode and a refusal before the first write change nothing', async t => {
  const { store, call, put, deploy } = await fixture(t);
  await put(identity('kept'), { location: 'eastus' });
  const before = JSON.stringify([...store.resources]);
  for (const mode of ['Complete', 'complete']) assert.equal((await deploy([bad('bad'), good('new')], { mode })).status, 501);
  const rule = { name: 'r', properties: { priority: 99, direction: 'Inbound', access: 'Allow', protocol: '*', sourcePortRange: '*', destinationPortRange: '*', sourceAddressPrefix: '*', destinationAddressPrefix: '*' } };
  const refused = await deploy([bad('bad'), good('new'), resource('Microsoft.Network/networkSecurityGroups', 'rules', { location: 'eastus', properties: { securityRules: [rule] } })]);
  assert.deepEqual([refused.status, refused.body.error.code], [400, 'InvalidTemplateDeployment']);
  assert.equal(JSON.stringify([...store.resources]), before);
  assert.equal((await call('GET', deployment)).status, 404);
});

test('rollback on error runs once after several failures, when the last step is done', async t => {
  const { call, deploy, failing, store } = await fixture(t);
  const rules = (name, version, apiVersion = '2023-09-01') => ({ type: 'Microsoft.Network/networkSecurityGroups', apiVersion, name, location: 'eastus', tags: { version }, properties: { securityRules: [] } });
  const stable = deployment.replace(/steps$/, 'stable');
  assert.equal((await deploy([rules('web', 'stable')], { at: stable })).body.properties.provisioningState, 'Succeeded');
  const { record, states } = await failing([rules('bad', 'new', '1900-01-01'), rules('worse', 'new', '1900-01-01'), rules('web', 'new'), rules('extra', 'new')],
    { onErrorDeployment: { type: 'SpecificDeployment', deploymentName: 'stable' } });
  assert.deepEqual(states, { bad: 'Failed', worse: 'Failed', web: 'Succeeded', extra: 'Succeeded' });
  assert.equal(record.onErrorDeployment.provisioningState, 'Succeeded');
  assert.equal(store.deployments.size, 3);
  assert.equal((await call('GET', securityGroup('web'))).body.tags.version, 'stable');
  assert.equal((await call('GET', securityGroup('extra'))).body.tags.version, 'new');
});

// A loop of three whose second item names a location the type is not offered in.
const loopWithBadItem = { ...good("[concat('item-', copyIndex())]", [], { location: "[if(equals(copyIndex(), 1), 'nowhere', 'eastus')]" }), copy: { name: 'loop', count: 3 } };

test('every form of a dependency that is accepted orders the step and holds it back', async t => {
  const { deploy, failing } = await fixture(t);
  const existing = { ...good('elsewhere', ['target']), existing: true };
  const on = (entry, target = bad('target'), more) => ({ waits: good('waits', [entry]), target, ...more });
  const reading = expression => ({ waits: good('waits', [], { tags: { seen: `[${expression}]` } }), target: bad('target') });
  const forms = {
    name: [on('target')], 'name in another case': [on('TARGET')], 'type and name': [on('Microsoft.Network/privateEndpoints/target')],
    ID: [on(network('privateEndpoints/target'))], 'ID with a trailing slash': [on(`${network('privateEndpoints/target')}/`)],
    'name of a child without its parent': [on('inner', resource('Microsoft.Network/privateDnsZones/virtualNetworkLinks', 'none.example/inner', linkBody(network('virtualNetworks/none'))))],
    'symbolic name': [on('target'), 'symbols'], 'existing resource': [on('there', bad('target'), { there: existing }), 'symbols'],
    'item of a loop': [on('target[1]', loopWithBadItem), 'symbols'], 'item of a loop by format()': [on("[format('target[{0}]', 1)]", loopWithBadItem), 'symbols'],
    'whole loop': [on('loop', loopWithBadItem)], 'whole loop by symbolic name': [on('target', loopWithBadItem), 'symbols'],
    'reference() by name': [reading("reference('target').provisioningState")], 'reference() by symbolic name': [reading("reference('target').provisioningState"), 'symbols'],
    'reference() in a parameter of a nested deployment': [{ ...on('target'), waits: nested('waits', [], [], { properties: { template: {
      parameters: { seen: { type: 'string' } }, resources: [good('waits')] }, parameters: { seen: { value: "[reference('target').provisioningState]" } } } }) }],
    'nested deployment without resources': [on('empty', bad('target'), { empty: nested('empty', [], ['target']) })],
    'nested deployment whose conditions are all false': [on('empty', bad('target'), { empty: nested('empty', [good('off', [], { condition: false })], ['target']) })],
    'nested deployments without resources in each other': [on('empty', bad('target'), { empty: nested('empty', [nested('emptier', [])], ['target']) })],
  };
  for (const [form, [resources, symbols]] of Object.entries(forms)) await t.test(form, async () => {
    const { states, operations } = await failing(symbols ? resources : Object.values(resources));
    assert.equal(states.waits, undefined, JSON.stringify(states));
    assert.equal(operations.length, resources.target.copy ? 3 : 1, 'only what is written has an operation');
  });

  // Without a failure the same links decide the order.
  const zone = resource('Microsoft.Network/privateDnsZones', 'first.example', { location: 'global', properties: {} });
  const order = async resources => {
    const { body } = await deploy(resources);
    assert.equal(body.properties.provisioningState, 'Succeeded', JSON.stringify(body));
    return body.properties.outputResources.map(each => each.id.split('/').at(-1));
  };
  assert.deepEqual(await order([good('waits', ['empty']), nested('empty', [], ['first.example']), zone]), ['first.example', 'waits']);
  const loop = { ...good("[concat('item-', copyIndex())]"), copy: { name: 'loop', count: 2 } };
  assert.deepEqual(await order({ waits: good('waits', ['items[1]']), items: loop }), ['item-1', 'waits', 'item-0']);

  for (const unknown of ['items[2]', 'items[x]', 'nothing', `${identity('nothing')}/`]) {
    const refused = await deploy({ waits: good('waits', [unknown]), items: loop });
    assert.deepEqual([refused.status, refused.body.error.code], [400, 'InvalidTemplate'], unknown);
  }
  const circle = await deploy([nested('one', [], ['two']), nested('two', [], ['one'])]);
  assert.equal(circle.status, 400);
  assert.match(circle.body.error.message, /Circular/);
});

test('reference() by name waits for the resource that it reads, not for a loop or a child of that name', async t => {
  const { call, deploy } = await fixture(t);
  const read = { tags: { seen: "[reference('web').principalId]" } };
  const loop = more => ({ ...good("[concat('web-', copyIndex())]", [], more), copy: { name: 'web', count: 2 } });
  const child = resource('Microsoft.Network/virtualNetworks/subnets', 'net/web', { properties: { addressPrefix: '10.0.0.0/24' } }, ['net', 'reader']);
  const net = resource('Microsoft.Network/virtualNetworks', 'net', { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] } } });
  for (const resources of [[loop(read), good('web')], [{ ...loop(), dependsOn: ['reader'] }, good('reader', [], read), good('web')], [child, net, good('reader', [], read), good('web')]]) {
    const { body } = await deploy(resources);
    assert.equal(body.properties?.provisioningState, 'Succeeded', JSON.stringify(body));
  }
  const { principalId } = (await call('GET', identity('web'))).body.properties;
  assert.equal((await call('GET', identity('reader'))).body.tags.seen, principalId);
});

test('the ID of a resource does not stand for an extension of the same name on another resource', async t => {
  const { deploy } = await fixture(t);
  const lock = (dependsOn, more) => resource('Microsoft.Authorization/locks', 'guard', { apiVersion: '2020-05-01', properties: { level: 'CanNotDelete' }, ...more }, dependsOn);
  const account = resource('Microsoft.Storage/storageAccounts', 'stguarded01', { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} });
  const guard = `${group}/providers/Microsoft.Authorization/locks/guard`;
  const { body } = await deploy([lock(['consumer', account.name], { scope: `Microsoft.Storage/storageAccounts/${account.name}` }), good('consumer', [guard]), lock([]), account]);
  assert.equal(body.properties?.provisioningState, 'Succeeded', JSON.stringify(body));
  const written = body.properties.outputResources.map(each => each.id);
  assert.ok(written.indexOf(guard) < written.indexOf(identity('consumer')), written.join());
  assert.ok(written.indexOf(identity('consumer')) < written.findIndex(each => each.includes('stguarded01/providers/')), written.join());
});

test('a resource group whose condition is false can be named by both of its IDs', async t => {
  const { deploy } = await fixture(t);
  const at = `${subscription}/providers/Microsoft.Resources/deployments/groups`;
  const off = { type: 'Microsoft.Resources/resourceGroups', apiVersion: '2022-09-01', name: 'rg-off', location: 'eastus', condition: false };
  for (const id of ["[subscriptionResourceId('Microsoft.Resources/resourceGroups', 'rg-off')]", groupId('rg-off')]) {
    const { body } = await deploy([off, nested('users', [good('user')], [id], { resourceGroup: 'rg-shared' })], { at });
    assert.equal(body.properties?.provisioningState, 'Succeeded', JSON.stringify(body));
  }
});

test('nested deployments with one name in two groups are kept apart', async t => {
  const { call, failing } = await fixture(t);
  const pair = first => [first, good('second', [first.name])];
  const module = at => `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/${at}/providers/Microsoft.Resources/deployments/same`;
  await failing([nested('same', pair(bad('first'))), nested('same', pair(good('first')), [], { resourceGroup: 'rg-shared' }),
    good('after-own', [module('rg-ledger')]), good('after-shared', [module('rg-shared')])]);
  const written = async (name, at) => (await call('GET', identity(name, at))).status === 200;
  assert.deepEqual([await written('second'), await written('second', shared), await written('after-own'), await written('after-shared')], [false, true, false, true]);
});

test('a nested deployment does not start with a value of a resource whose update failed', async t => {
  const { call, put, failing } = await fixture(t);
  await put(identity('known'), { location: 'eastus' });
  const reader = nested('reader', [], [], { properties: { template: { parameters: { id: { type: 'string' } }, resources: [good('inside', [], { tags: { id: "[parameters('id')]" } })] },
    parameters: { id: { value: "[reference('known').principalId]" } } } });
  const { states } = await failing([reader, good('known', [], { location: 'nowhere' }), good('beside'), good('after', ['reader'])]);
  assert.deepEqual(states, { known: 'Failed', beside: 'Succeeded' });
  assert.equal((await call('GET', identity('inside'))).status, 404);
});

test('an error that is found after a failure has an operation', async t => {
  const { failing } = await fixture(t);
  const absent = `[reference('${identity('absent')}', '2023-01-31').principalId]`;
  const reader = nested('reader', [], [], { properties: { template: { parameters: { id: { type: 'string' } }, resources: [good('inside')] }, parameters: { id: { value: absent } } } });
  const { record, operations, states } = await failing([bad('bad'), good('unreadable', [], { tags: { id: absent } }), reader, good('after', ['unreadable']), good('after-reader', ['reader']), good('beside')]);
  assert.deepEqual(states, { bad: 'Failed', unreadable: 'Failed', reader: 'Failed', beside: 'Succeeded' });
  for (const name of ['unreadable', 'reader']) {
    const { statusCode, statusMessage } = operations.find(each => each.targetResource.resourceName === name);
    assert.deepEqual([statusCode, statusMessage.status, statusMessage.error.code], ['NotFound', 'Failed', 'ResourceNotFound']);
  }
  assert.match(record.error.details[0].message, /privateEndpoints\/bad/);
});

test('what the emulator does not have fails the request after a failure too, and the deployment keeps both', async t => {
  const { call, deploy } = await fixture(t);
  const gap = resource('Microsoft.Network/routeServers', 'gap', { location: 'eastus', properties: {} });
  for (const step of [gap, nested('module', [gap])]) {
    const answer = await deploy([bad('bad'), step, good('later')]);
    assert.equal(answer.status, 501, JSON.stringify(answer.body));
    const { properties } = (await call('GET', deployment)).body;
    assert.deepEqual([properties.provisioningState, properties.error], ['Failed', answer.body.error]);
    assert.match(properties.error.code, /^GlobalStack/);
    assert.deepEqual((await call('GET', `${deployment}/operations`)).body.value.map(({ properties: each }) =>
      [each.targetResource.resourceName, each.provisioningState, each.statusCode]), [['bad', 'Failed', 'BadRequest'], ['gap', 'Failed', 'NotImplemented']]);
    assert.equal((await call('GET', identity('later'))).status, 404);
  }
});

test('an injected provisioning failure holds back its dependents', async t => {
  const fault = { code: 'Injected', message: 'The resource could not be provisioned.' };
  const { call, failing } = await fixture(t, { provisioningFault: ({ resourceId }) => resourceId.endsWith('/stslow01') ? { durationMs: 0, error: fault } : null });
  const slow = resource('Microsoft.Storage/storageAccounts', 'stslow01', { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} });
  const { record, states } = await failing([slow, good('waits', ['stslow01']), good('beside')]);
  assert.deepEqual(states, { stslow01: 'Failed', beside: 'Succeeded' });
  assert.deepEqual(record.error.details, [fault]);
  assert.equal((await call('GET', identity('waits'))).status, 404);
});

test('a private DNS zone is deleted after its links, or with its resource group', async t => {
  const { call, put } = await fixture(t);
  const { id } = await put(network('virtualNetworks/net'), { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] } } });
  const zone = network('privateDnsZones/steps.example'), link = `${zone}/virtualNetworkLinks/net`;
  const linkAgain = async () => { await put(zone, { location: 'global' }); await put(link, linkBody(id)); };
  await linkAgain();
  for (const path of [zone, zone.toUpperCase().replace('/PROVIDERS/', '/providers/').replace('PRIVATEDNSZONES', 'privateDnsZones')]) {
    const refused = await call('DELETE', path);
    assert.deepEqual([refused.status, refused.body.error.code], [409, 'CannotDeleteResource'], path);
    assert.match(refused.body.error.message, /^Cannot delete resource while nested resources exist\. .*'Microsoft\.Network\/privateDnsZones\/steps\.example\/virtualNetworkLinks\/net'/);
  }
  assert.deepEqual([(await call('GET', zone)).status, (await call('GET', link)).status], [200, 200]);
  for (const path of [link, zone]) {
    assert.ok((await call('DELETE', path)).status < 300, path);
    assert.equal((await afterDelete(call, path)).status, 404, path);
  }
  await linkAgain();
  assert.ok((await call('DELETE', group)).status < 300);
  assert.equal((await call('GET', zone)).status, 404);
});

test('what failed outside a nested deployment that is expanded late counts inside it, and the other way round', async t => {
  const { call, put, deploy, failing } = await fixture(t);
  const at = `${subscription}/providers/Microsoft.Resources/deployments/groups`;
  const makeGroup = (name, location, dependsOn) => ({ type: 'Microsoft.Resources/resourceGroups', apiVersion: '2022-09-01', name, location, dependsOn });
  await put(identity('known'), { location: 'eastus' });
  await put(groupId('rg-shared-too'), { location: 'eastus' });
  const space = { addressSpace: { addressPrefixes: ['10.0.0.0/16'] } };
  for (const name of ['net', 'network']) await put(network(`virtualNetworks/${name}`), { location: 'eastus', properties: space });
  // A parameter that reads a resource by its ID makes the template expand when the deployment is reached.
  const late = (name, resources, dependsOn, more) => nested(name, [], dependsOn, { ...more, properties: { expressionEvaluationOptions: { scope: 'inner' },
    template: { parameters: { id: { type: 'string' } }, resources }, parameters: { id: { value: `[reference('${identity('known')}', '2023-01-31').principalId]` } } } });
  const subnet = (net, name, range) => resource('Microsoft.Network/virtualNetworks/subnets', `${net}/${name}`, { properties: { addressPrefix: range } });
  const status = async (...ids) => { const found = []; for (const id of ids) found.push((await call('GET', id)).status); return found; };
  const into = (resourceGroup, name) => nested(`into-${name}`, [good(name)], [], { resourceGroup });

  // The group is asked for last, and by a list two levels up.
  const lateInLedger = late('outer', [late('inner', [into('rg-shared', 'in-shared'), into('rg-shared-too', 'in-too')])], [], { resourceGroup: 'rg-ledger' });
  const groups = await failing([makeGroup('rg-waits', 'eastus', ['outer']), lateInLedger, makeGroup('rg-shared', 'westus2')], { at });
  assert.deepEqual(groups.states, { 'rg-shared': 'Failed', 'in-too': 'Succeeded' });
  assert.deepEqual(await status(identity('in-shared', shared), groupId('rg-waits')), [404, 404]);

  const failingNet = resource('Microsoft.Network/virtualNetworks', 'net', { location: 'nowhere', properties: space });
  const inside = await failing([failingNet, late('late', [subnet('net', 'one', '10.0.1.0/24'), subnet('network', 'one', '10.0.1.0/24')])]);
  assert.deepEqual(inside.states, { net: 'Failed', 'network/one': 'Succeeded' });
  const outside = await failing([late('late', [failingNet]), nested('eager', [subnet('net', 'two', '10.0.2.0/24'), subnet('network', 'two', '10.0.2.0/24')])]);
  assert.deepEqual(outside.states, { net: 'Failed', 'network/two': 'Succeeded' });
  const both = await failing([late('late', [failingNet]), late('later', [subnet('net', 'three', '10.0.3.0/24'), subnet('network', 'three', '10.0.3.0/24')])]);
  assert.deepEqual(both.states, { net: 'Failed', 'network/three': 'Succeeded' });
  assert.deepEqual(await status(...['one', 'two', 'three'].map(name => network(`virtualNetworks/net/subnets/${name}`))), [404, 404, 404]);

  const again = await failing([nested('first', [failingNet]), late('second', [resource('Microsoft.Network/virtualNetworks', 'net', { location: 'eastus', properties: space }), subnet('net', 'four', '10.0.4.0/24')])]);
  assert.equal(again.states['net/four'], 'Succeeded', 'the last write of the network counts');

  // Without a failure the late deployment runs after the groups, also for a group that does not exist yet.
  const { body } = await deploy([makeGroup('rg-waits', 'eastus', ['outer']), late('outer', [into('rg-new', 'in-new')], [], { resourceGroup: 'rg-ledger' }), makeGroup('rg-new', 'eastus')], { at });
  assert.deepEqual(body.properties.outputResources?.map(each => each.id.split('/').at(-1)), ['rg-new', 'in-new', 'rg-waits'], JSON.stringify(body));
});

test('a nested deployment that failed has no outputs for a step that reads them by ID', async t => {
  const { call, failing } = await fixture(t);
  const module = name => `[reference('${group}/providers/Microsoft.Resources/deployments/${name}').outputs.word.value]`;
  const withOutput = (name, resources) => nested(name, [], [], { properties: { template: { resources, outputs: { word: { type: 'string', value: 'given' } } } } });
  const { states, operations } = await failing([withOutput('broken', [nested('deep', [bad('bad')]), good('beside')]), withOutput('whole', [good('fine')]),
    good('reads-broken', [], { tags: { word: module('broken') } }), good('reads-whole', [], { tags: { word: module('whole') } })]);
  assert.deepEqual(states, { bad: 'Failed', beside: 'Succeeded', fine: 'Succeeded', 'reads-broken': 'Failed', 'reads-whole': 'Succeeded' });
  assert.match(operations.find(each => each.targetResource.resourceName === 'reads-broken').statusMessage.error.message, /'broken' did not succeed/);
  assert.equal((await call('GET', identity('reads-whole'))).body.tags.word, 'given');
});

test('of two nested deployments with one ID, the last one that ends gives the outcome for a step that reads it', async t => {
  const { call, failing } = await fixture(t);
  const same = resources => nested('same', [], [], { properties: { template: { resources, outputs: { word: { type: 'string', value: 'given' } } } } });
  const read = (name, dependsOn) => good(name, dependsOn, { tags: { word: `[reference('${group}/providers/Microsoft.Resources/deployments/same').outputs.word.value]` } });
  const broken = nested('left', [same([bad('bad')])]), whole = nested('right', [same([good('fine')]), read('inside', ['same'])]);
  const { states } = await failing([broken, whole, read('outside', ['right'])]);
  assert.deepEqual(states, { bad: 'Failed', fine: 'Succeeded', inside: 'Succeeded', outside: 'Succeeded' });
  assert.equal((await call('GET', identity('inside'))).body.tags.word, 'given');
  assert.deepEqual((await failing([whole, broken, read('last')])).states, { fine: 'Succeeded', inside: 'Succeeded', bad: 'Failed', last: 'Failed' });
});

for (const [title, resources] of [['no resources', []], ['only false conditions', [good('off', [], { condition: false })]]]) {
  test(`a nested deployment with ${title} that is held back has no outputs`, async t => {
    const { call, failing } = await fixture(t);
    const at = `${subscription}/providers/Microsoft.Resources/deployments/groups`;
    const empty = (name, dependsOn, more) => nested(name, [], dependsOn, { ...more, properties: { template: { resources, outputs: { word: { type: 'string', value: 'given' } } } } });
    const reader = (name, module, from = group) => good(name, [], { tags: { word: `[reference('${from}/providers/Microsoft.Resources/deployments/${module}').outputs.word.value]` } });

    const { states } = await failing([bad('bad'), empty('held', ['bad']), nested('around', [empty('inner')], ['bad']), nested('beside', [bad('bad-too'), empty('deep', ['bad-too'])]), empty('free'),
      reader('by-id', 'held'), reader('by-id-inner', 'inner'), reader('by-id-deep', 'deep'), reader('by-id-free', 'free'), good('by-name', ['held'])]);
    assert.deepEqual(states, { bad: 'Failed', 'bad-too': 'Failed', 'by-id': 'Failed', 'by-id-inner': 'Failed', 'by-id-deep': 'Failed', 'by-id-free': 'Succeeded' });
    for (const name of ['by-id', 'by-id-inner', 'by-id-deep', 'by-name']) assert.equal((await call('GET', identity(name))).status, 404, name);

    // The outcome is not known yet when this one reads.
    const before = await failing([reader('early', 'held'), bad('bad'), empty('held', ['bad'])]);
    assert.deepEqual(before.states, { early: 'Succeeded', bad: 'Failed' });

    const failingGroup = { type: 'Microsoft.Resources/resourceGroups', apiVersion: '2022-09-01', name: 'rg-shared', location: 'westus2' };
    const inGroup = await failing([failingGroup, empty('held', [], { resourceGroup: 'rg-shared' }),
      nested('readers', [reader('from-group', 'held', shared)], [], { resourceGroup: 'rg-ledger' }), nested('named', [good('named')], ['held'], { resourceGroup: 'rg-ledger' })], { at });
    assert.deepEqual(inGroup.states, { 'rg-shared': 'Failed', 'from-group': 'Failed' });
  });
}

test('a nested deployment waits for the writes of another one that it names with an existing resource or by full ID', async t => {
  const { call, put, deploy, failing } = await fixture(t);
  const at = `${subscription}/providers/Microsoft.Resources/deployments/groups`;
  const type = 'Microsoft.ManagedIdentity/userAssignedIdentities';
  const existing = (name, more) => ({ type, apiVersion: '2023-01-31', name, existing: true, ...more });
  const module = (name, resources, dependsOn, more) => nested(name, [], dependsOn, { ...more, properties: { template: { languageVersion: '2.0', resources } } });
  const tag = (name, value) => good(name, [], { tags: { value } });
  const readers = target => module('readers', {
    target: existing(target),
    bySymbol: tag('by-symbol', "[reference('target').principalId]"),
    dependsOnSymbol: good('depends-on-symbol', ['target']),
    dependsOnId: good('depends-on-id', [identity(target)]),
    // Without a declaration that is written, only the ID tells.
    off: good(`${target}-off`, [], { condition: false }),
    dependsOnOff: good('depends-on-off', [identity(`${target}-off`)]),
    free: good('free'),
  });
  const names = ['by-symbol', 'depends-on-symbol', 'depends-on-id', 'depends-on-off'];

  const { body } = await deploy([readers('target'), nested('writer', [good('target'), good('target-off')])]);
  assert.equal(body.properties?.provisioningState, 'Succeeded', JSON.stringify(body));
  const order = body.properties.outputResources.map(each => each.id.split('/').at(-1));
  assert.deepEqual([...order].sort(), [...names, 'free', 'target', 'target-off'].sort());
  for (const name of names) assert.ok(order.indexOf(name) > order.indexOf(name === 'depends-on-off' ? 'target-off' : 'target'), order.join());
  const operations = (await call('GET', `${deployment}/operations`)).body.value;
  assert.equal(operations.length, 7);
  assert.equal((await call('GET', identity('by-symbol'))).body.tags.value, (await call('GET', identity('target'))).body.properties.principalId);
  for (const name of names) await call('DELETE', identity(name));

  // The resources exist, and writing them again fails. This holds in both orders, and a reader that is expanded late knows it too.
  const broken = nested('writer', [good('target', [], { location: 'nowhere' }), good('target-off', [], { location: 'nowhere' })]);
  const late = nested('late', [], [], { properties: { expressionEvaluationOptions: { scope: 'inner' }, parameters: { id: { value: `[reference('${identity('target')}', '2023-01-31').principalId]` } },
    template: { languageVersion: '2.0', parameters: { id: { type: 'string' } }, resources: { target: existing('target'), late: good('late', ['target']), lateFree: good('late-free') } } } });
  for (const resources of [[readers('target'), broken, late], [broken, late, readers('target')]]) {
    assert.deepEqual((await failing(resources)).states, { free: 'Succeeded', 'late-free': 'Succeeded', target: 'Failed', 'target-off': 'Failed' });
  }

  // The same for a nested deployment and for a resource group.
  const byDeployment = await failing([module('readers', { other: { type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name: 'writer', existing: true, properties: {} }, after: good('after', ['other']) }), broken]);
  assert.deepEqual(byDeployment.states, { target: 'Failed', 'target-off': 'Failed' });
  const makeGroup = (name, location, dependsOn) => ({ type: 'Microsoft.Resources/resourceGroups', apiVersion: '2022-09-01', name, location, dependsOn });
  const groupReader = module('readers', { other: { type: 'Microsoft.Resources/resourceGroups', apiVersion: '2022-09-01', name: 'rg-late', existing: true }, after: good('after', ['other']) }, [], { resourceGroup: 'rg-ledger' });
  await put(groupId('rg-late'), { location: 'eastus' });
  const byGroup = await failing([groupReader, makeGroup('rg-late', 'westus2', ['first']), nested('first', [good('first')], [], { resourceGroup: 'rg-shared' })], { at });
  assert.deepEqual(byGroup.states, { first: 'Succeeded', 'rg-late': 'Failed' });

  // Two nested deployments that name each other's existing resources are not circular, because each resource has an order.
  const each = (name, own, other) => module(name, { other: existing(other), own: good(own), [`after-${own}`]: good(`after-${own}`, [identity(other)]) });
  const crossed = await deploy([each('left', 'one', 'two'), each('right', 'two', 'one')]);
  assert.equal(crossed.body.properties?.provisioningState, 'Succeeded', JSON.stringify(crossed.body));
});

test('an existing resource holds back the steps that come after a nested deployment failed to write it', async t => {
  const { call, put, failing } = await fixture(t);
  await put(identity('target'), { location: 'eastus' });
  const existing = (name, dependsOn) => ({ type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name, existing: true, dependsOn });
  const late = nested('late', [], [], { properties: { expressionEvaluationOptions: { scope: 'inner' }, parameters: { id: { value: `[reference('${identity('target')}', '2023-01-31').principalId]` } },
    template: { parameters: { id: { type: 'string' } }, resources: [good('target', [], { location: 'nowhere' })] } } });
  const readers = when => ({
    [`${when}Symbol`]: good(`${when}-symbol`, ['known']),
    [`${when}Id`]: good(`${when}-id`, [identity('target')]),
    [`${when}Chain`]: good(`${when}-chain`, ['through']),
  });
  const { states } = await failing({ known: existing('target'), through: existing('other', ['known']), ...readers('before'),
    module: nested('module', [good('inside')], ['known']), late, ...readers('after'), afterModule: good('after-module', ['module']), free: good('free') });
  assert.deepEqual(states, { 'before-symbol': 'Succeeded', 'before-id': 'Succeeded', 'before-chain': 'Succeeded', inside: 'Succeeded', target: 'Failed', 'after-module': 'Succeeded', free: 'Succeeded' });
  for (const name of ['after-symbol', 'after-id', 'after-chain']) assert.equal((await call('GET', identity(name))).status, 404, name);
});

test('an error quotes only the value of its own field', async t => {
  const { call } = await fixture(t);
  const secret = randomUUID(), site = `${group}/providers/Microsoft.Web/sites/quoted`;
  const properties = { siteConfig: { appSettings: [{ name: 'a', value: 'b', tags: secret }] }, tags: secret };
  const refused = await call('PUT', site, { location: 'eastus', properties, tags: [] }, '2023-12-01');
  assert.deepEqual([refused.status, refused.body.error.code, refused.body.error.message], [400, 'InvalidRequestContent', 'The tags property must be an object.']);
  const quoted = await call('PUT', site, { location: 'eastus', properties, tags: 'mine' }, '2023-12-01');
  assert.match(quoted.body.error.message, /Error converting value "mine" to type/);
  assert.equal(JSON.stringify([refused.body, quoted.body]).includes(secret), false);
  const vault = { properties: { tags: secret }, tags: 'mine', location: 'eastus' }, text = JSON.stringify(vault);
  const placed = await call('PUT', `${group}/providers/Microsoft.KeyVault/vaults/quoted`, vault, '2023-07-01');
  assert.ok(placed.body.error.message.endsWith(`Path 'tags', line 1, position ${text.indexOf('"mine"') + 6}.'.`), placed.body.error.message);
  for (const [path, version, name, body] of [['Microsoft.Authorization/locks/quoted', '2020-05-01', 'level', {}],
    ['Microsoft.Logic/workflows/quoted', '2019-05-01', 'state', { definition: { triggers: {}, actions: {}, contentVersion: '1.0.0.0' } }], ['Microsoft.EventGrid/topics/quoted', '2022-06-15', 'inputSchema', {}]]) {
    const wrong = await call('PUT', `${group}/providers/${path}`, { location: 'eastus', tags: { [name]: secret }, properties: { ...body, [name]: 'mine' } }, version);
    assert.match(wrong.body.error.message, /Error converting value "mine" to type/, name);
    assert.equal(JSON.stringify(wrong.body).includes(secret), false, name);
  }
});
