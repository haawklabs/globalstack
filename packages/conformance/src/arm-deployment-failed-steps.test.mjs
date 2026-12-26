import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const [broken, corrected] = JSON.parse(readFileSync(new URL('../../../fixtures/azure-scenario-captures/deployment-failed-steps.json', import.meta.url), 'utf8')).deployments;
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

async function fixture(t) {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  async function call(method, path, body) {
    const type = path.includes('/providers/') ? path.split('/providers/').at(-1) : 'Microsoft.Resources';
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=${versionOf(type)}`, { method,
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
    { location: 'eastus', properties: { mode: 'Incremental', template: { resources }, ...properties } });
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

/** The private storage template of the recording, with or without its defects. */
function recordedTemplate(range, linked) {
  const account = 'stledgerdata01', zone = 'privatelink.blob.core.windows.net', role = '00000000-0000-0000-0000-000000000201';
  const accountId = `${group}/providers/Microsoft.Storage/storageAccounts/${account}`, subnet = network('virtualNetworks/vnet-ledger/subnets/endpoints');
  const zoneId = network(`privateDnsZones/${zone}`), endpoint = network('privateEndpoints/pe-ledger-blob');
  return [
    resource('Microsoft.Storage/storageAccounts', account, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} }),
    resource('Microsoft.Storage/storageAccounts/blobServices/containers', `${account}/default/ledger-records`, { properties: { publicAccess: 'None' } }, [accountId]),
    resource('Microsoft.Network/privateDnsZones', zone, { location: 'global', properties: {} }),
    resource('Microsoft.Network/virtualNetworks/subnets', 'vnet-ledger/endpoints', { properties: { addressPrefix: range } }),
    resource('Microsoft.Network/privateDnsZones/virtualNetworkLinks', `${zone}/link-ledger`, linkBody(linked), [zoneId]),
    resource('Microsoft.Network/privateEndpoints', 'pe-ledger-blob', { location: 'eastus', properties: { subnet: { id: subnet },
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
  const space = (prefix, subnets) => ({ location: 'eastus', properties: { addressSpace: { addressPrefixes: [prefix] }, subnets } });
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
  assert.equal((await call('GET', link)).status, 404);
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
  assert.equal(direct.status, 409);
  assert.deepEqual(direct.body.error, { code: 'BadRequest', message: 'Virtual network associated with the link cannot be changed.' });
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
  const { failing, deploy } = await fixture(t);
  const zone = { location: 'global', properties: {} };
  const { states, record } = await failing([bad('bad'),
    good('reads-by-name', [], { tags: { seen: "[reference('bad').provisioningState]" } }),
    good('reads-by-id', [], { tags: { seen: `[reference('${network('privateEndpoints/bad')}', '2024-05-01').provisioningState]` } }),
    resource('Microsoft.Network/privateEndpoints/privateDnsZoneGroups', 'bad/default', { properties: { privateDnsZoneConfigs: [] } }),
    resource('Microsoft.Network/privateDnsZones', 'steps.example', zone)]);
  assert.deepEqual(states, { bad: 'Failed', 'steps.example': 'Succeeded' });
  assert.match(record.error.details[0].message, /privateEndpoints\/bad/);

  // What the emulator does not have stays visible, also behind another failure.
  const gap = await deploy([bad('bad'), resource('Microsoft.Network/routeServers', 'gap', { location: 'eastus', properties: {} })]);
  assert.ok(gap.status >= 400, JSON.stringify(gap.body));
  assert.match(gap.body.error.code, /^GlobalStack/);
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

test('rollback on error runs once, after the last step', async t => {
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
