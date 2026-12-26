import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const subscription = '/subscriptions/00000000-0000-0000-0000-000000000000';
const group = `${subscription}/resourceGroups/rg-app`, shared = `${subscription}/resourceGroups/rg-shared`;
const network = (name, at = group) => `${at}/providers/Microsoft.Network/${name}`;
const accountIn = (at, name) => `${at}/providers/Microsoft.Storage/storageAccounts/${name}`;
const vnet = network('virtualNetworks/net'), subnet = `${vnet}/subnets/endpoints`, account = accountIn(group, 'refsaccount');
const zone = network('privateDnsZones/privatelink.blob.core.windows.net');
const endpoint = network('privateEndpoints/pe'), zoneGroup = `${endpoint}/privateDnsZoneGroups/default`, link = `${zone}/virtualNetworkLinks/net`;
const deployment = `${group}/providers/Microsoft.Resources/deployments/refs`;
const versionOf = path => /resourceGroups\/[^/]+$/.test(path) || path.includes('/deployments/') ? '2022-09-01' : /privateDnsZones\//i.test(path) ? '2020-06-01'
  : /Microsoft\.Storage/i.test(path) ? '2023-01-01' : /Microsoft\.KeyVault/i.test(path) ? '2023-07-01' : '2023-09-01';

const storage = { location: 'eastus', sku: { name: 'Standard_LRS' }, kind: 'StorageV2' };
const space = { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: [{ name: 'endpoints', properties: { addressPrefix: '10.0.1.0/24' } }] } };
const connection = (id, groupIds = ['blob']) => [{ name: 'c', properties: { privateLinkServiceId: id, groupIds } }];
const endpointBody = ({ subnetId = subnet, target = account, groupIds, manual } = {}) => ({ location: 'eastus', properties: { subnet: { id: subnetId },
  privateLinkServiceConnections: connection(target, groupIds), ...(manual ? { manualPrivateLinkServiceConnections: manual } : {}) } });
const linkBody = id => ({ location: 'global', properties: { registrationEnabled: false, virtualNetwork: { id } } });
const zoneGroupBody = id => ({ properties: { privateDnsZoneConfigs: [{ name: 'blob', properties: { privateDnsZoneId: id } }] } });

async function fixture(t) {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  async function call(method, path, body) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=${versionOf(path)}`, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  const put = async (path, body) => {
    const result = await call('PUT', path, body);
    assert.ok(result.status < 300, `${path}: ${result.status} ${JSON.stringify(result.body)}`);
    return result.body;
  };
  const deploy = resources => call('PUT', deployment, { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources } } });
  for (const id of [group, shared]) await put(id, { location: 'eastus' });
  return { call, put, deploy };
}

async function seeded(t) {
  const f = await fixture(t);
  await f.put(vnet, space);
  await f.put(account, storage);
  await f.put(zone, { location: 'global' });
  await f.put(endpoint, endpointBody());
  await f.put(zoneGroup, zoneGroupBody(zone));
  await f.put(link, linkBody(vnet));
  return f;
}

function resourceOf(id, body, dependsOn = []) {
  const [namespace, ...path] = id.split('/providers/')[1].split('/');
  return { type: [namespace, ...path.filter((_, index) => index % 2 === 0)].join('/'), name: path.filter((_, index) => index % 2 === 1).join('/'),
    apiVersion: versionOf(id), dependsOn, ...body };
}

const refusals = [
  ['a missing subnet', endpoint, endpointBody({ subnetId: `${vnet}/subnets/gone` }), 'InvalidResourceReference', /subnets\/GONE referenced by resource .*privateEndpoints\/pe was not found/],
  ['a subnet of a missing network', endpoint, endpointBody({ subnetId: network('virtualNetworks/gone/subnets/endpoints') }), 'InvalidResourceReference', /not found/],
  ['a missing target account', endpoint, endpointBody({ target: accountIn(group, 'goneaccount') }), 'InvalidResourceReference', /goneaccount/],
  ['an account of another group', endpoint, endpointBody({ target: accountIn(shared, 'refsaccount') }), 'InvalidResourceReference', /RG-SHARED/],
  ['a target that is not a resource ID', endpoint, endpointBody({ target: 'refsaccount' }), 'InvalidResourceId', /refsaccount/],
  ['an unknown group ID', endpoint, endpointBody({ groupIds: ['nonsense'] }), 'BadRequest', /'nonsense'.*blob_secondary/],
  ['an unknown group ID after a valid one', endpoint, endpointBody({ groupIds: ['blob', 'vault'] }), 'BadRequest', /'vault'/],
  ['a group ID that is an object', endpoint, endpointBody({ groupIds: [{ toString: null }] }), 'InvalidRequestFormat', /Cannot parse/],
  ['a group ID in a nested list', endpoint, endpointBody({ groupIds: [['blob']] }), 'InvalidRequestFormat', /Cannot parse/],
  ['a manual group ID that is an object', endpoint, endpointBody({ manual: connection(account, [{ toString: null }]) }), 'InvalidRequestFormat', /Cannot parse/],
  ['a missing manual target', endpoint, endpointBody({ manual: connection(accountIn(group, 'goneaccount')) }), 'InvalidResourceReference', /goneaccount/],
  ['an unknown manual group ID', endpoint, endpointBody({ manual: connection(account, ['nonsense']) }), 'BadRequest', /'nonsense'/],
  ['a missing linked network', link, linkBody(network('virtualNetworks/gone')), 'BadRequest', /virtualNetworks\/gone/],
  ['a missing zone', zoneGroup, zoneGroupBody(network('privateDnsZones/gone.example')), 'InvalidResourceReference', /privateDnsZones\/GONE\.EXAMPLE/],
];

for (const [label, id, body, code, message] of refusals) {
  test(`${label} is refused by PUT and by deployment, and the earlier resource stays`, async t => {
    const { call, deploy } = await seeded(t);
    const before = (await call('GET', id)).body;
    const direct = await call('PUT', id, body);
    assert.equal(direct.status, 400);
    assert.equal(direct.body.error.code, code);
    assert.match(direct.body.error.message, message);

    const resource = resourceOf(id, body);
    const tag = resourceOf(account, { ...storage, tags: { step: 'first' } });
    assert.equal((await deploy([tag])).body.properties.provisioningState, 'Succeeded');
    const failed = await deploy([{ ...tag, tags: { step: 'second' } }, { ...resource, dependsOn: [account] }]);
    assert.equal(failed.status, 200);
    const record = (await call('GET', deployment)).body.properties;
    assert.equal(record.provisioningState, 'Failed');
    assert.ok(JSON.stringify(record.error).includes(`"${code}"`), JSON.stringify(record.error));
    assert.equal((await call('GET', account)).body.tags.step, 'second', 'the steps before the refused one are written');
    assert.deepEqual((await call('GET', id)).body, before);
  });
}

test('a refused resource that did not exist is not stored', async t => {
  const { call, put } = await fixture(t);
  await put(vnet, space);
  assert.equal((await call('PUT', endpoint, endpointBody())).status, 400);
  assert.equal((await call('GET', endpoint)).status, 404);
});

test('a zone link and a zone group need their parent', async t => {
  const { call, put } = await fixture(t);
  await put(vnet, space);
  await put(zone, { location: 'global' });
  assert.equal((await call('PUT', network('privateDnsZones/gone.example/virtualNetworkLinks/net'), linkBody(vnet))).body.error.code, 'ParentResourceNotFound');
  assert.equal((await call('PUT', zoneGroup, zoneGroupBody(zone))).body.error.code, 'ParentResourceNotFound');
});

test('references in odd case and to another group are accepted, also on an update', async t => {
  const { put } = await seeded(t);
  await put(accountIn(shared, 'sharedaccount'), storage);
  await put(network('virtualNetworks/hub', shared), space);
  await put(network('privateDnsZones/shared.example', shared), { location: 'global' });
  await put(endpoint, endpointBody());
  await put(endpoint, endpointBody({ subnetId: subnet.toUpperCase(), target: account.toUpperCase(), groupIds: ['Blob'] }));
  await put(link, linkBody(vnet.toUpperCase()));
  await put(zoneGroup, zoneGroupBody(zone.toUpperCase()));
  await put(endpoint, endpointBody({ subnetId: network('virtualNetworks/hub/subnets/endpoints', shared), target: accountIn(shared, 'sharedaccount'), groupIds: ['dfs_secondary'] }));
  await put(`${zone}/virtualNetworkLinks/hub`, linkBody(network('virtualNetworks/hub', shared)));
  await put(zoneGroup, zoneGroupBody(network('privateDnsZones/shared.example', shared)));
});

test('resources of the same template count as existing', async t => {
  const { deploy } = await fixture(t);
  const result = await deploy([
    resourceOf(zoneGroup, zoneGroupBody(zone), [endpoint, zone]), resourceOf(link, linkBody(vnet), [zone, vnet]),
    resourceOf(endpoint, endpointBody(), [vnet, account]), resourceOf(zone, { location: 'global' }), resourceOf(account, storage), resourceOf(vnet, space),
  ]);
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.equal(result.body.properties.provisioningState, 'Succeeded');
});

test('group IDs are checked only for a type with a known list, and existence only for a type that can be stored', async t => {
  const { call, put } = await seeded(t);
  const vault = `${group}/providers/Microsoft.KeyVault/vaults/refs-vault`;
  assert.equal((await call('PUT', endpoint, endpointBody({ target: vault, groupIds: ['anything'] }))).body.error.code, 'InvalidResourceReference');
  await put(vault, { location: 'eastus', properties: { tenantId: '00000000-0000-0000-0000-000000000000', sku: { family: 'A', name: 'standard' }, accessPolicies: [] } });
  await put(endpoint, endpointBody({ target: vault, groupIds: ['anything'] }));
  await put(endpoint, endpointBody({ target: network('privateLinkServices/pls'), groupIds: ['anything'] }));
});

test('manual connections with a valid target or an alias are accepted', async t => {
  const { put } = await seeded(t);
  await put(endpoint, endpointBody({ groupIds: ['file_secondary'], manual: connection(account, ['file']) }));
  await put(endpoint, endpointBody({ manual: connection('pls.11111111-2222-3333-4444-555555555555.eastus.azure.privatelinkservice', []) }));
});

test('an odd-case resource type in the URL is checked as well', async t => {
  const { call } = await seeded(t);
  const odd = id => id.replace('Microsoft.Network/privateEndpoints', 'microsoft.network/PRIVATEENDPOINTS').replace('/privateDnsZoneGroups/', '/privatednszonegroups/');
  assert.equal((await call('PUT', odd(endpoint), endpointBody({ groupIds: ['nonsense'] }))).body.error.code, 'BadRequest');
  assert.equal((await call('PUT', odd(zoneGroup), zoneGroupBody(network('privateDnsZones/gone.example')))).body.error.code, 'InvalidResourceReference');
});
