import { createReplayTransport } from './arm-replay-transport.mjs';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmRequestHandler } from '../../azure-control-plane/src/server.mjs';

const subscription = '/subscriptions/00000000-0000-0000-0000-000000000000';
const group = subscription + '/resourceGroups/rg';
const network = group + '/providers/Microsoft.Network';
const table = network + '/routeTables/backend';
const asg = network + '/applicationSecurityGroups/web';
const child = table + '/routes/discard-legacy';
const location = 'northeurope';
const apiVersion = '2024-05-01';
const route = { addressPrefix: '10.90.0.0/16', nextHopType: 'None' };

async function fixture() {
  const store = new ResourceStore();
  const handle = createArmRequestHandler({ store });
  async function call(method, path, body, headers = {}, version = apiVersion) {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      method, url: path.startsWith('http') ? new URL(path).pathname + new URL(path).search : path + '?api-version=' + version,
      headers: { host: 'localhost', authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json', ...headers },
    });
    const result = {};
    await handle(req, { req, setHeader() {}, writeHead(status, headers) { Object.assign(result, { status, headers }); },
      end(text) { result.body = text ? JSON.parse(text) : null; } });
    return result;
  }
  assert.equal((await call('PUT', group, { location }, {}, '2022-09-01')).status, 201);
  const deploy = (resources, parameters = {}, values = {}) => call('PUT', group + '/providers/Microsoft.Resources/deployments/net', { properties: {
    mode: 'Incremental', parameters: values, template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      contentVersion: '1.0.0.0', parameters, resources } } }, {}, '2022-09-01');
  return { store, call, deploy };
}

test('inline and child routes share state and refused writes preserve the table', async () => {
  const { store, call } = await fixture();
  const created = await call('PUT', table, { location, properties: { disableBgpRoutePropagation: true } });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.properties.routes, []);
  const put = await call('PUT', child, { properties: route });
  assert.equal(put.status, 201);
  assert.equal(put.body.properties.provisioningState, 'Updating');
  assert.equal((await call('GET', put.headers['azure-asyncoperation'])).body.status, 'Succeeded');
  const read = await call('GET', child);
  assert.deepEqual(read.body.properties, { ...route, provisioningState: 'Succeeded', hasBgpOverride: false });
  assert.deepEqual((await call('GET', table + '/routes')).body.value, [read.body]);
  assert.deepEqual((await call('GET', table)).body.properties.routes, [read.body]);
  const before = structuredClone([...store.resources]);
  for (const change of [{ nextHopType: 'VirtualAppliance' }, { nextHopIpAddress: '10.0.0.4' },
    { addressPrefix: '10.1.1.1/16' }, { nextHopType: 'bad' }, { nextHopType: 'VirtualAppliance', nextHopIpAddress: 'bad' }]) {
    const result = await call('PUT', child, { properties: { ...route, ...change } });
    assert.equal(result.status, 400);
    if (change.nextHopType === 'VirtualAppliance' && !change.nextHopIpAddress) assert.equal(result.body.error.code, 'MissingNextHopIpAddress');
  }
  for (const path of [child, table]) {
    assert.equal((await call('DELETE', path, undefined, { 'x-forwarded-proto': 'bad\nvalue' })).status, 400);
    assert.equal((await call('PATCH', path, { tags: { key: 'a'.repeat(257) } })).status, 400);
  }
  assert.deepEqual([...store.resources], before);
  const tagged = await call('PATCH', child, { tags: { team: 'app' } });
  assert.deepEqual(tagged.body.tags, { team: 'app' });
  assert.ok((await call('PUT', table, { location, properties: { routes: [
    { name: 'office', properties: route }, { name: 'OFFICE', properties: route },
  ] } })).status >= 400);
  assert.deepEqual((await call('GET', child)).body, tagged.body);
  const patch = await call('PATCH', table, { tags: { env: 'test' } });
  assert.equal(patch.body.properties.disableBgpRoutePropagation, true);
  assert.notEqual(patch.body.etag, tagged.body.etag);
  assert.deepEqual((await call('GET', subscription + '/providers/Microsoft.Network/routeTables')).body.value, [patch.body]);
  await call('PUT', table, { location, properties: { routes: [{ name: 'office', properties: route }] } });
  assert.equal((await call('GET', child)).status, 404);
  const deleted = await call('DELETE', table + '/routes/office');
  assert.equal(deleted.status, 202);
  assert.ok(deleted.headers.location);
  assert.deepEqual((await call('GET', table)).body.properties.routes, []);
});

test('top level subnets validate the collection and route table references', async () => {
  const { call } = await fixture();
  const vnet = network + '/virtualNetworks/app';
  const nsg = network + '/networkSecurityGroups/remote';
  const put = subnets => call('PUT', vnet, { location, subnets, properties: { addressSpace: { addressPrefixes: ['10.20.0.0/16'] } } });
  assert.equal((await put({})).status, 400);
  assert.equal((await put([null])).status, 400);
  assert.equal((await put([])).status, 201);
  assert.equal((await call('PUT', nsg, { location: 'westus' })).status, 201);
  const properties = { addressPrefix: '10.20.1.0/24', networkSecurityGroup: { id: nsg } };
  assert.equal((await put([{ name: 'backend', properties }])).status, 200);
  const before = await call('GET', vnet);
  const refused = await put([{ name: 'backend', properties: { ...properties, routeTable: { id: table } } }]);
  assert.equal(refused.body.error.code, 'InvalidResourceReference');
  assert.deepEqual((await call('GET', vnet)).body, before.body);
});

test('subnets, interface configurations and rules require live targets and prevent deletion', async () => {
  const { call, deploy } = await fixture();
  const vnet = network + '/virtualNetworks/app';
  const subnet = vnet + '/subnets/backend';
  const nic = network + '/networkInterfaces/n';
  const nsg = network + '/networkSecurityGroups/n';
  const v = { location, properties: { addressSpace: { addressPrefixes: ['10.20.0.0/16'] },
    subnets: [{ name: 'backend', properties: { addressPrefix: '10.20.1.0/24', routeTable: { id: table } } }] } };
  const n = { location, properties: { ipConfigurations: [{ name: 'ip', properties: { subnet: { id: subnet }, applicationSecurityGroups: [{ id: asg }] } }] } };
  const rule = { properties: { sourceApplicationSecurityGroups: [{ id: asg }], destinationAddressPrefix: '*',
    protocol: 'Tcp', sourcePortRange: '*', destinationPortRange: '443', priority: 100, access: 'Allow', direction: 'Inbound' } };
  assert.equal((await call('PUT', vnet, v)).body.error.code, 'InvalidResourceReference');
  await call('PUT', table, { location });
  assert.equal((await call('PUT', vnet, v)).status, 201);
  assert.equal((await call('GET', table)).body.properties.subnets[0].id.toLowerCase(), subnet.toLowerCase());
  assert.equal((await call('DELETE', table)).status, 400);
  await call('PUT', nsg, { location });
  for (const [path, body] of [[nic, n], [nsg + '/securityRules/r', rule]]) {
    assert.equal((await call('PUT', path, body)).body.error.code, 'InvalidResourceReference');
    assert.equal((await call('PUT', asg, { location })).status, 201);
    const patched = await call('PATCH', asg, { tags: { team: 'app' } });
    assert.deepEqual(patched.body.tags, { team: 'app' });
    assert.deepEqual((await call('GET', network + '/applicationSecurityGroups')).body.value, [patched.body]);
    assert.equal((await call('PUT', path, body)).status, 201);
    assert.equal((await call('DELETE', asg)).status, 400);
    await call('DELETE', path);
    assert.equal((await call('DELETE', asg)).status, 202);
    assert.equal((await call('GET', asg)).body.error.code, 'ResourceNotFound');
  }
  const other = subscription + '/resourceGroups/other';
  const target = asg.replace(group, other);
  const inline = { type: 'Microsoft.Network/networkSecurityGroups', name: 'n', apiVersion, location,
    properties: { securityRules: [{ name: 'r', properties: { ...rule.properties, sourceApplicationSecurityGroups: [{ id: target }] } }] } };
  const failed = await deploy([inline]);
  assert.equal((await call('GET', failed.headers['azure-asyncoperation'])).body.error.details[0].code, 'InvalidResourceReference');
  await call('PUT', other, { location }, {}, '2022-09-01');
  await call('PUT', target, { location });
  const refs = [{ id: target, token: "[parameters('token')]" }];
  inline.properties.securityRules[0].properties = { ...rule.properties, destinationAddressPrefix: undefined,
    sourceApplicationSecurityGroups: refs, destinationApplicationSecurityGroups: refs };
  const deployed = await deploy([inline], { token: { type: 'secureString' } }, { token: { value: 'private-value' } });
  assert.equal(deployed.body.properties.provisioningState, 'Succeeded');
  const saved = (await call('GET', nsg + '/securityRules/r')).body.properties;
  assert.deepEqual(saved.sourceApplicationSecurityGroups, [{ id: target }]);
  assert.deepEqual(saved.destinationApplicationSecurityGroups, [{ id: target }]);
  assert.equal((await call('DELETE', other, undefined, {}, '2022-09-01')).status, 501);
  assert.equal((await call('GET', target)).status, 200);
  assert.equal((await call('PUT', subnet, { properties: { addressPrefix: '10.20.1.0/24' } })).status, 200);
  assert.equal((await call('DELETE', table)).status, 202);
});

test('cross group references block deletion of targets and their resource group', async () => {
  const { call, store } = await fixture();
  const other = subscription + '/resourceGroups/other';
  const remoteTable = table.replace(group, other);
  const remoteGroup = asg.replace(group, other);
  const vnet = network + '/virtualNetworks/app';
  await call('PUT', other, { location }, {}, '2022-09-01');
  for (const id of [remoteTable, remoteGroup]) assert.equal((await call('PUT', id, { location })).status, 201);
  const attached = await call('PUT', vnet, { location, properties: {
    addressSpace: { addressPrefixes: ['10.20.0.0/16'] },
    subnets: [{ name: 'backend', properties: { addressPrefix: '10.20.1.0/24', routeTable: { id: remoteTable } } }],
  } });
  assert.equal(attached.status, 201);
  assert.equal((await call('GET', remoteTable)).body.properties.subnets[0].id.toLowerCase(), (vnet + '/subnets/backend').toLowerCase());
  async function blocked(id) {
    const before = structuredClone([...store.resources]);
    assert.equal((await call('DELETE', id)).status, 400);
    assert.equal((await call('DELETE', other, undefined, {}, '2022-09-01')).status, 501);
    assert.deepEqual([...store.resources], before);
  }
  await blocked(remoteTable);
  assert.equal((await call('DELETE', vnet)).status, 200);
  const rules = [{ name: 'web', properties: { sourceApplicationSecurityGroups: [{ id: remoteGroup }],
    destinationAddressPrefix: '*', protocol: 'Tcp', sourcePortRange: '*', destinationPortRange: '443',
    priority: 100, access: 'Allow', direction: 'Inbound' } }];
  assert.equal((await call('PUT', network + '/networkSecurityGroups/n', { location, properties: { securityRules: rules } })).status, 201);
  await blocked(remoteGroup);
});

test('templates validate route fields before writes and resolve references at write time', async () => {
  const { store, call, deploy } = await fixture();
  const parents = ['applicationSecurityGroups', 'routeTables'].map(type => ({ type: 'Microsoft.Network/' + type, apiVersion, name: 'backend', location }));
  const item = { type: 'Microsoft.Network/routeTables/routes', apiVersion, name: 'backend/r', properties: route, dependsOn: [table] };
  const bad = await deploy([...parents, { ...item, properties: { ...route, nextHopType: 'VirtualAppliance' } }]);
  assert.equal(bad.body.error.details[0].code, 'MissingNextHopIpAddress');
  assert.equal(store.resources.size, 0);
  const vnet = { type: 'Microsoft.Network/virtualNetworks', name: 'app', apiVersion, location,
    properties: { addressSpace: { addressPrefixes: ['10.20.0.0/16'] },
      subnets: [{ name: 'backend', properties: { addressPrefix: '10.20.1.0/24', routeTable: { id: table } } }] } };
  await deploy([vnet]);
  const failed = await call('GET', group + '/providers/Microsoft.Resources/deployments/net', undefined, {}, '2022-09-01');
  assert.equal(failed.body.properties.provisioningState, 'Failed');
  assert.equal(failed.body.properties.error.details[0].code, 'InvalidResourceReference');
  assert.equal(store.resources.size, 0);
  const accepted = await deploy([...parents, item, { ...item, name: 'backend/office',
    properties: { addressPrefix: '172.16.0.0/16', nextHopType: 'VirtualAppliance', nextHopIpAddress: '10.20.1.4' } },
    { ...vnet, dependsOn: [table] }]);
  assert.equal(accepted.body.properties.provisioningState, 'Succeeded');
  assert.equal((await call('GET', network + '/applicationSecurityGroups/backend')).status, 200);
  assert.equal((await call('GET', table + '/routes')).body.value.length, 2);
  assert.equal((await call('DELETE', table)).status, 400);
  let visits = 0;
  const ofType = store.resources.ofType.bind(store.resources);
  store.resources.ofType = type => {
    const records = ofType(type);
    if (type.toLowerCase() === 'microsoft.network/virtualnetworks/subnets') visits += records.length;
    return records;
  };
  const more = await deploy(['one', 'two'].map(name => ({ ...parents[1], name })));
  assert.equal(more.body.properties.provisioningState, 'Succeeded');
  assert.equal(visits, 0);
  assert.equal((await call('GET', network + '/routeTables')).body.value.length, 3);
  assert.equal(visits, 1);
});

test('routes retain service tags and reject invalid networks', async () => {
  const call = createReplayTransport(), version = '?api-version=' + apiVersion;
  await call('PUT', group + '?api-version=2022-09-01', { location });
  await call('PUT', table + version, { location });
  const put = addressPrefix => call('PUT', child + version, { properties: { ...route, addressPrefix } });
  for (const tag of ['Storage', 'Storage.WestEurope', 'Custom2.Region']) {
    await put(tag);
    assert.equal((await call('GET', child + version)).body.properties.addressPrefix, tag);
  }
  const saved = (await call('GET', child + version)).body;
  assert.equal((await put('10.0.0.0/33')).status, 400);
  assert.deepEqual((await call('GET', child + version)).body, saved);
});

test('service endpoint policies keep inline definitions through tag updates and lists', async () => {
  const { call, deploy } = await fixture();
  const path = network + '/serviceEndpointPolicies/storage';
  const storage = { name: 'accounts', properties: { service: 'Microsoft.Storage', description: 'x'.repeat(140),
    serviceResources: [subscription, group, group + '/providers/Microsoft.Storage/storageAccounts/uncreated'] } };
  const alias = { name: 'alias', properties: { service: 'Global', serviceResources: ['/services/AzureMonitor'] } };
  const put = serviceEndpointPolicyDefinitions => call('PUT', path, { location, properties: { serviceEndpointPolicyDefinitions } });
  const created = await put([]);
  assert.equal(created.status, 201);
  assert.equal(created.body.properties.provisioningState, 'Updating');
  assert.equal((await call('GET', created.headers['azure-asyncoperation'])).body.status, 'Succeeded');
  const updated = await put([storage, alias]);
  assert.equal(updated.status, 200);
  const repeated = await put([storage, { name: 'alias', properties: { serviceResources: ['/services/AzureMonitor'], service: 'Global' } }]);
  assert.equal(repeated.body.etag, updated.body.etag);
  assert.equal(repeated.body.properties.provisioningState, 'Succeeded');
  const tagged = (await call('PATCH', path, { tags: { team: 'app' } })).body;
  assert.deepEqual(tagged.tags, { team: 'app' });
  assert.ok(tagged.etag && tagged.etag !== updated.body.etag);
  assert.ok(tagged.properties.resourceGuid);
  assert.equal(tagged.properties.resourceGuid, created.body.properties.resourceGuid);
  assert.deepEqual(tagged.properties.serviceEndpointPolicyDefinitions.map(d => d.properties),
    [storage, alias].map(d => ({ ...d.properties, provisioningState: 'Succeeded' })));
  for (const scope of [group, subscription]) {
    assert.deepEqual((await call('GET', scope + '/providers/Microsoft.Network/serviceEndpointPolicies')).body.value, [tagged]);
  }
  for (const change of [{ service: 'Other' }, { serviceResources: [] }, { serviceResources: [network + '/virtualNetworks/app'] },
    { service: 'Global' }, { description: 'x'.repeat(141) }, { extra: true }]) {
    assert.equal((await put([{ ...storage, properties: { ...storage.properties, ...change } }])).status, 400);
  }
  assert.equal((await put([{ ...storage, name: { toString: 42 } }])).status, 400);
  assert.equal((await put([storage, { ...alias, name: 'ACCOUNTS' }])).status, 400);
  assert.deepEqual((await call('GET', path)).body, tagged);
  assert.deepEqual((await call('GET', path + '/serviceEndpointPolicyDefinitions')).body.value, tagged.properties.serviceEndpointPolicyDefinitions);
  assert.equal((await call('DELETE', path)).status, 202);
  const result = await deploy([{ type: 'Microsoft.Network/serviceEndpointPolicies', apiVersion, location, name: 'storage',
    properties: { serviceEndpointPolicyDefinitions: [storage] } }]);
  assert.equal(result.body.properties.provisioningState, 'Succeeded');
});

test('policy definition requests update the inline list and policy etag', async () => {
  const { call, deploy } = await fixture();
  const type = 'Microsoft.Network/serviceEndpointPolicies';
  const policy = network + '/serviceEndpointPolicies/storage';
  const list = policy + '/serviceEndpointPolicyDefinitions';
  const id = list + '/accounts';
  const properties = { service: 'Microsoft.Storage', serviceResources: [group] };
  assert.equal((await call('PUT', id, { properties })).status, 404);
  const parent = { type, name: 'storage', location, apiVersion };
  const item = { type: type + '/serviceEndpointPolicyDefinitions', name: 'storage/accounts', apiVersion, properties, dependsOn: [policy] };
  assert.equal((await deploy([parent, { ...item, properties: {} }])).status, 400);
  assert.equal((await call('GET', policy)).status, 404);
  const created = await call('PUT', policy, { location });
  const put = await call('PUT', id, { properties });
  assert.equal(put.status, 201);
  assert.equal(put.body.properties.provisioningState, 'Updating');
  assert.equal((await call('GET', put.headers['azure-asyncoperation'])).body.status, 'Succeeded');
  const read = (await call('GET', id)).body;
  assert.equal(read.id, id);
  assert.deepEqual(read.properties, { ...properties, provisioningState: 'Succeeded' });
  const saved = (await call('GET', policy)).body;
  assert.notEqual(saved.etag, created.body.etag);
  assert.deepEqual(saved.properties.serviceEndpointPolicyDefinitions, [read]);
  assert.equal((await call('PUT', id, { properties: { ...properties, serviceResources: [] } })).status, 400);
  assert.deepEqual((await call('GET', policy)).body, saved);
  assert.equal((await call('PUT', id, { properties: { service: 'Global', serviceResources: ['/services/AzureMonitor'] } })).status, 200);
  const removed = await call('DELETE', id);
  assert.equal(removed.status, 202);
  assert.equal((await call('GET', removed.headers.location)).status, 204);
  assert.deepEqual((await call('GET', list)).body.value, []);
  for (const method of ['GET', 'DELETE']) assert.equal((await call(method, id)).status, 404);
  assert.equal((await deploy([parent, item])).body.properties.provisioningState, 'Succeeded');
  assert.deepEqual((await call('GET', id)).body.properties, read.properties);
});

test('subnets require local policies and protect both associations', async () => {
  const { call, store } = await fixture();
  const vnet = network + '/virtualNetworks/app';
  const subnet = vnet + '/subnets/backend';
  const [first, second, remote] = ['one', 'two', 'remote'].map(name => network + '/serviceEndpointPolicies/' + name);
  const properties = (...ids) => ({ addressPrefix: '10.20.1.0/24', serviceEndpointPolicies: ids.map(id => ({ id })) });
  const addressSpace = { addressPrefixes: ['10.20.0.0/16'] };
  const detached = { addressPrefix: '10.20.1.0/24' };
  const put = (props = properties(first, second, first)) => call('PUT', vnet, { location, properties: {
    addressSpace, subnets: [{ name: 'backend', properties: props }] } });
  await call('PUT', first, { location });
  assert.equal((await put()).status, 400);
  assert.equal((await call('GET', vnet)).status, 404);
  await call('PUT', second, { location });
  await call('PUT', remote, { location: 'westus' });
  assert.equal((await put()).status, 201);
  const before = structuredClone([...store.resources]);
  assert.equal((await call('PUT', subnet, { properties: properties(first, remote) })).status, 400);
  assert.equal((await call('PUT', vnet, { location: 'westus', properties: { addressSpace } })).status, 400);
  for (const path of [first, second]) {
    assert.deepEqual((await call('GET', path)).body.properties.subnets.map(s => s.id.toLowerCase()), [subnet.toLowerCase()]);
    assert.equal((await call('DELETE', path)).status, 400);
  }
  assert.deepEqual([...store.resources], before);
  assert.equal((await put(detached)).status, 200);
  assert.equal((await call('DELETE', second)).status, 202);
  assert.equal((await call('PUT', subnet, { properties: properties(first) })).status, 200);
  assert.equal((await call('PUT', subnet, { properties: detached })).status, 200);
  assert.equal((await call('DELETE', first)).status, 202);
});
