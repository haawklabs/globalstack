import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { graderResources, largerThan } from '../../../apps/emulator/grader.mjs';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';

const { subscriptionId, tenantId, accessToken } = localIdentity;
const group = `/subscriptions/${subscriptionId}/resourceGroups/rg-connections`;
const network = name => `${group}/providers/Microsoft.Network/${name}`;
const vnet = network('virtualNetworks/net'), subnet = `${vnet}/subnets/endpoints`, endpoint = network('privateEndpoints/pe');
const account = `${group}/providers/Microsoft.Storage/storageAccounts/connectedacct`, vault = `${group}/providers/Microsoft.KeyVault/vaults/connected`;
const automatic = 'privateLinkServiceConnections', manual = 'manualPrivateLinkServiceConnections';
const approved = { status: 'Approved', description: 'Auto-approved', actionsRequired: 'None' };
const pending = { status: 'Pending', description: 'Awaiting approval', actionsRequired: 'None' };
const issuer = 'https://login.example.test/tenant/v2.0';
const space = (...subnets) => ({ location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] },
  subnets: subnets.map(([name, addressPrefix]) => ({ name, properties: { addressPrefix } })) } });
const workload = ['workload', '10.0.0.0/24'];
const versions = [[/Microsoft\.Authorization/, '2022-04-01'], [/resourceGroups\/[^/]+$/, '2022-09-01'], [/deployments/, '2022-09-01'], [/Microsoft\.Storage/, '2023-01-01'], [/KeyVault/, '2023-07-01'], [/virtualNetworks\/[^/]+$/, '2023-11-01'], [/./, '2023-09-01']];

const body = (list, target = account, groupId = 'blob', state = null) => ({ location: 'eastus', properties: { subnet: { id: subnet },
  [list]: [{ name: 'c', properties: { privateLinkServiceId: target, groupIds: [groupId], ...(state ? { privateLinkServiceConnectionState: state } : {}) } }] } });
const stateOf = (resource, list = automatic) => resource.properties[list].map(item => item.properties.privateLinkServiceConnectionState);
const listed = resource => resource.properties.privateEndpointConnections.map(({ properties }) => [properties.privateEndpoint.id, properties.privateLinkServiceConnectionState.status]);

// What an export and a snapshot hold of a resource.
const exported = (store, id) => serializeState(store).resources.find(({ value }) => value.id === id).value;
const deployment = resources => ({ properties: { mode: 'Incremental', template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
  contentVersion: '1.0.0.0', resources } } });

async function fixture(t, options = {}) {
  const store = new ResourceStore({ maxRecordBytes: Infinity });
  const server = createArmServer({ store, ...options });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const call = async (method, path, content, token = accessToken) => {
    const version = versions.find(([pattern]) => pattern.test(path))[1];
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=${version}`, { method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: content && JSON.stringify(content) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const done = async (...request) => {
    const result = await call(...request);
    assert.ok(result.status < 300, `${request[1]}: ${result.status} ${JSON.stringify(result.body)}`);
    return result.body;
  };
  await done('PUT', group, { location: 'eastus' });
  await done('PUT', vnet, space(workload));
  await done('PUT', subnet, { properties: { addressPrefix: '10.0.1.0/24' } });
  await done('PUT', account, { location: 'eastus', sku: { name: 'Standard_LRS' }, kind: 'StorageV2' });
  const ready = async id => { while ((await done('GET', id)).properties.provisioningState !== 'Succeeded'); };
  await ready(account);
  return { store, call, done, ready };
}

test('an automatic connection is approved and its target lists it until the endpoint is deleted', async t => {
  const { store, call, done } = await fixture(t);
  assert.deepEqual((await done('GET', account)).properties.privateEndpointConnections, []);
  const answer = await done('PUT', endpoint, body(automatic));
  for (const read of [answer, await done('GET', endpoint), (await done('GET', network('privateEndpoints'))).value[0]]) {
    assert.deepEqual([stateOf(read), read.properties[manual]], [[approved], []]);
  }
  const { properties: { privateEndpointConnections: [connection, ...others] } } = await done('GET', account);
  assert.deepEqual(others, []);
  assert.deepEqual(connection, { id: `${account}/privateEndpointConnections/${connection.name}`, name: connection.name,
    type: 'Microsoft.Storage/storageAccounts/privateEndpointConnections',
    properties: { provisioningState: 'Succeeded', privateEndpoint: { id: endpoint }, privateLinkServiceConnectionState: approved } });
  assert.deepEqual((await done('GET', account.replace(/\/[^/]+$/, ''))).value[0].properties.privateEndpointConnections, [connection]);
  assert.deepEqual((await done('GET', `${account}/privateEndpointConnections`)).value, [connection]);
  assert.deepEqual(await done('GET', connection.id), connection);

  // A client that sends back what it read must not leave the connection behind.
  const { location, sku, kind, properties } = await done('GET', account);
  await done('PUT', account, { location, sku, kind, properties });
  assert.equal(Object.hasOwn(exported(store, account).properties, 'privateEndpointConnections'), false);

  const refused = await call('DELETE', connection.id);
  assert.deepEqual([refused.status, refused.body.error.code], [501, 'GlobalStackResourceTypeNotEmulated']);
  assert.deepEqual(listed(await done('GET', account)), [[endpoint, 'Approved']]);
  await done('DELETE', endpoint);
  assert.deepEqual((await done('GET', account)).properties.privateEndpointConnections, []);
  assert.deepEqual((await done('GET', `${account}/privateEndpointConnections`)).value, []);
  assert.equal((await call('GET', connection.id)).status, 404);
});

test('a manual connection is pending, whatever state the request sends', async t => {
  const { call, done } = await fixture(t);
  await done('PUT', endpoint, body(manual, account, 'blob', { status: 'Approved' }));
  assert.deepEqual(stateOf(await done('GET', endpoint), manual), [pending]);
  assert.deepEqual(listed(await done('GET', account)), [[endpoint, 'Pending']]);
  await done('PUT', endpoint, body(automatic, account, 'blob', { status: 'Rejected' }));
  const changed = await done('GET', endpoint);
  assert.deepEqual([stateOf(changed), changed.properties[manual]], [[approved], []]);
  for (const properties of [{ [automatic]: [], [manual]: [] }, { [manual]: 'none' }]) {
    const refused = await call('PUT', endpoint, { location: 'eastus', properties: { subnet: { id: subnet }, ...properties } });
    assert.deepEqual([refused.status, refused.body.error.code], [400, 'MissingParameterOnPrivateEndpoint']);
  }
});

test('a write keeps the state that the connection has', async t => {
  const { store, done } = await fixture(t);
  await done('PUT', endpoint, body(manual));
  // The emulator has no request to reject a connection, a loaded state can hold one.
  store.resources.get(endpoint.toLowerCase()).properties[manual][0].properties.privateLinkServiceConnectionState = { status: 'Rejected' };
  await done('PUT', endpoint, body(manual));
  assert.deepEqual(stateOf(await done('GET', endpoint), manual), [{ status: 'Rejected' }]);
  assert.deepEqual(listed(await done('GET', account)), [[endpoint, 'Rejected']]);
  const other = account.replace('connectedacct', 'otheracct');
  await done('PUT', other, { location: 'eastus', sku: { name: 'Standard_LRS' }, kind: 'StorageV2' });
  await done('PUT', endpoint, body(manual, other));
  assert.deepEqual(stateOf(await done('GET', endpoint), manual), [pending]);
});

test('connections keep the order of their endpoints when an endpoint changes its target', () => {
  const store = new ResourceStore();
  const [a, b] = ['a', 'b'].map(name => `${group}/providers/Microsoft.Storage/storageAccounts/${name}`);
  const connect = (name, target) => {
    const id = `${group}/providers/Microsoft.Network/privateEndpoints/${name}`;
    store.resources.set(id.toLowerCase(), { id, type: 'Microsoft.Network/privateEndpoints', properties: {
      privateLinkServiceConnections: [{ name: 'c', properties: { privateLinkServiceId: target } }] } });
    return id;
  };
  const one = connect('one', a), two = connect('two', b);
  connect('one', b);
  const { properties } = store.linked()({ id: b, name: 'b', type: 'Microsoft.Storage/storageAccounts', properties: {} });
  assert.deepEqual(properties.privateEndpointConnections.map(each => each.properties.privateEndpoint.id), [one, two]);
});

test('other targets list their connections too', async t => {
  const { store, done } = await fixture(t);
  await done('PUT', vault, { location: 'eastus', properties: { tenantId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } });
  assert.equal((await done('GET', vault)).properties.privateEndpointConnections, undefined);
  await done('PUT', endpoint, body(automatic, vault, 'vault'));
  assert.deepEqual(listed(await done('GET', vault)), [[endpoint, 'Approved']]);
  assert.equal((await done('GET', `${vault}/privateEndpointConnections`)).value.length, 1);
  assert.deepEqual((await done('GET', account)).properties.privateEndpointConnections, []);
  const gateway = network('applicationGateways/gw');
  store.resources.set(gateway.toLowerCase(), { id: gateway, name: 'gw', type: 'Microsoft.Network/applicationGateways', properties: {} });
  await done('PUT', endpoint, body(automatic, gateway, 'frontend'));
  assert.deepEqual(listed(await done('GET', gateway)), [[endpoint, 'Approved']]);
});

test('nobody is known to approve a connection to an alias', async t => {
  const { done } = await fixture(t);
  await done('PUT', endpoint, body(automatic, 'service.00000000-0000-0000-0000-000000000001.eastus.azure.privatelinkservice'));
  assert.deepEqual(stateOf(await done('GET', endpoint)), [pending]);
});

test('an automatic connection needs the permission to approve on the target', async t => {
  const { publicKey, privateKey } = await generateKeyPair('RS256', { modulusLength: 2048 });
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const { store, call, done } = await fixture(t, { authorization: { trusts: [{ issuer, tenantId, subscriptionIds: [subscriptionId], jwks: { keys: [jwk] } }] } });
  const principal = randomUUID(), now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ oid: principal, tid: tenantId }).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(issuer)
    .setAudience('https://management.azure.com/').setIssuedAt(now - 5).setNotBefore(now - 5).setExpirationTime('10m').sign(privateKey);
  const definition = `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions`, custom = `${definition}/${randomUUID()}`;
  // A custom role and its assignment, as a restored state could hold them. The management API takes only roles that read.
  store.resources.set(custom.toLowerCase(), { id: custom, name: custom.split('/').at(-1), type: 'Microsoft.Authorization/roleDefinitions',
    properties: { assignableScopes: [group], permissions: [{ actions: ['Microsoft.Network/privateEndpoints/write', 'Microsoft.Resources/deployments/write'] }] } });
  const given = `${group}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`;
  store.resources.set(given.toLowerCase(), { id: given, type: 'Microsoft.Authorization/roleAssignments',
    properties: { scope: group, principalId: principal, roleDefinitionId: custom } });
  const refused = await call('PUT', endpoint, body(automatic), token);
  assert.deepEqual([refused.status, refused.body.error.code], [403, 'LinkedAuthorizationFailed']);
  assert.match(refused.body.error.message, /'Microsoft\.Storage\/storageAccounts\/privateEndpointConnectionsApproval\/action' on the linked scope/);
  await done('PUT', endpoint, body(automatic, 'service.00000000-0000-0000-0000-000000000001.eastus.azure.privatelinkservice'), token);
  assert.deepEqual(stateOf(await done('GET', endpoint)), [pending]);
  await done('PUT', endpoint, body(manual), token);
  assert.deepEqual(listed(await done('GET', account)), [[endpoint, 'Pending']]);
  await done('PUT', `${account}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`,
    { properties: { principalId: principal, principalType: 'ServicePrincipal', roleDefinitionId: `${definition}/b24988ac-6180-42a0-ab88-20f7382dd24c` } });
  await done('PUT', endpoint, body(automatic), token);
  assert.deepEqual(listed(await done('GET', account)), [[endpoint, 'Approved']]);

  // An unchanged connection needs no new approval, another group does.
  const second = network('privateEndpoints/second');
  await done('PUT', second, body(automatic));
  for (const id of store.resources.keys()) if (id.startsWith(`${account}/providers/microsoft.authorization/`.toLowerCase())) store.resources.delete(id);
  await done('PUT', second, body(automatic), token);
  assert.deepEqual(stateOf(await done('GET', second)), [approved]);
  assert.equal((await call('PUT', second, body(automatic, account, 'file'), token)).status, 403);
  await done('DELETE', second);

  // A deployment asks for the same permission.
  const target = `${group}/providers/Microsoft.Resources/deployments/pe`, other = account.replace('connectedacct', 'otheracct');
  await done('PUT', other, { location: 'eastus', sku: { name: 'Standard_LRS' }, kind: 'StorageV2' });
  const failed = await call('PUT', target, deployment([{ type: 'Microsoft.Network/privateEndpoints', apiVersion: '2023-09-01', name: 'pe', ...body(automatic, other) }]), token);
  assert.equal(failed.body.properties.provisioningState, 'Accepted');
  assert.match(JSON.stringify((await done('GET', target)).properties.error), /LinkedAuthorizationFailed/);
  assert.deepEqual(listed(await done('GET', account)), [[endpoint, 'Approved']]);
});

test('a virtual network lists the subnets created on their own, and no subnet has a location', async t => {
  const { store, done } = await fixture(t);
  const names = resource => resource.properties.subnets.map(item => item.name);
  const read = async () => [await done('GET', vnet), (await done('GET', network('virtualNetworks'))).value[0],
    ...graderResources(store, { type: 'Microsoft.Network/virtualNetworks' })];
  for (const answer of await read()) assert.deepEqual(names(answer), ['workload', 'endpoints']);
  const { value } = await done('GET', `${vnet}/subnets`), { properties: { subnets } } = await done('GET', vnet);
  assert.deepEqual(subnets, value.map(({ id, name, type, properties }) => ({ id, name, type, properties })));
  for (const answer of [...value, await done('GET', subnet), await done('PUT', subnet, { properties: { addressPrefix: '10.0.2.0/24' } })]) {
    assert.equal(Object.hasOwn(answer, 'location'), false, answer.id);
  }
  assert.equal((await done('GET', vnet)).properties.subnets[1].properties.addressPrefix, '10.0.2.0/24');

  // What was read can be written back. A list without a subnet removes it, and no list leaves them.
  await done('PUT', vnet, await done('GET', vnet));
  assert.equal(Object.hasOwn(exported(store, vnet).properties, 'subnets'), false);
  const { type, location, properties: { addressSpace } } = await done('GET', vnet);
  await done('PUT', `${group}/providers/Microsoft.Resources/deployments/again`,
    deployment([{ type, apiVersion: '2023-11-01', name: 'net', location, properties: { addressSpace } }]));
  await done('PUT', vnet, { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] } } });
  for (const answer of await read()) assert.deepEqual(names(answer), ['workload', 'endpoints']);
  await done('DELETE', `${vnet}/subnets/workload`);
  for (const answer of await read()) assert.deepEqual(names(answer), ['endpoints']);
  assert.deepEqual(names(await done('PUT', vnet, space(workload))), ['workload']);
  assert.deepEqual((await done('GET', `${vnet}/subnets`)).value.map(item => item.name), ['workload']);
});

test('a deleted or changed subnet leaves nothing behind in its virtual network', async t => {
  const { call, done, ready } = await fixture(t);
  const gateway = network('natGateways/nat'), ip = network('publicIPAddresses/ip');
  await done('PUT', ip, { location: 'eastus', sku: { name: 'Standard' }, properties: { publicIPAllocationMethod: 'Static' } });
  await ready(ip);
  await done('PUT', gateway, { location: 'eastus', sku: { name: 'Standard' }, properties: { publicIpAddresses: [{ id: ip }] } });
  await ready(gateway);
  await done('PUT', subnet, { properties: { addressPrefix: '10.0.1.0/24', natGateway: { id: gateway } } });
  await done('PUT', vnet, await done('GET', vnet));
  const attached = await call('DELETE', gateway);
  assert.deepEqual([attached.status, attached.body.error.code], [400, 'CannotDeleteNatGatewayAssociatedToSubnet']);
  await done('PUT', subnet, { properties: { addressPrefix: '10.0.1.0/24' } });
  await done('DELETE', gateway);
});

test('a virtual network finds its subnets whatever it and its group are named', async t => {
  const { done } = await fixture(t);
  for (const [groupName, name] of [['subnets', 'net'], ['virtualNetworks', 'subnets']]) {
    const parent = group.replace('rg-connections', groupName), id = `${parent}/providers/Microsoft.Network/virtualNetworks/${name}`;
    await done('PUT', parent, { location: 'eastus' });
    assert.deepEqual((await done('PUT', id, { ...space(), properties: { addressSpace: space().properties.addressSpace } })).properties.subnets, []);
    await done('PUT', `${id}/subnets/subnets`, { properties: { addressPrefix: '10.0.1.0/24' } });
    assert.deepEqual((await done('GET', id)).properties.subnets.map(item => item.id), [`${id}/subnets/subnets`]);
  }
});

test('an inline subnet keeps what the request says of it, and not a state', async t => {
  const { done } = await fixture(t);
  await done('PUT', vnet, { location: 'eastus', properties: { ...space().properties,
    subnets: [{ name: 'workload', properties: { addressPrefix: '10.0.0.0/24', defaultOutboundAccess: false, provisioningState: 'Failed' } }] } });
  const { properties } = await done('GET', `${vnet}/subnets/workload`);
  assert.deepEqual([properties.defaultOutboundAccess, properties.provisioningState], [false, 'Succeeded']);
});

test('a virtual network written back as it was read leaves the tags of its subnets', async t => {
  const { done } = await fixture(t);
  await done('PUT', subnet, { tags: { owner: 'me' }, properties: { addressPrefix: '10.0.1.0/24' } });
  await done('PUT', vnet, await done('GET', vnet));
  assert.deepEqual((await done('GET', subnet)).tags, { owner: 'me' });
});

test('a list that an earlier version stored is never shown', async t => {
  const { store, done } = await fixture(t);
  await done('PUT', vault, { location: 'eastus', properties: { tenantId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } });
  await done('PUT', endpoint, body(automatic, vault, 'vault'));
  const document = serializeState(store);
  document.resources.find(({ value }) => value.id === vault).value.properties.privateEndpointConnections = [{ name: 'old' }];
  document.resources.find(({ value }) => value.id === vnet).value.properties.subnets = [{ name: 'old' }];
  restoreState(store, document);
  assert.deepEqual([listed(await done('GET', vault)), exported(store, vnet).properties.subnets], [[[endpoint, 'Approved']], undefined]);
  await done('DELETE', endpoint);
  assert.equal((await done('GET', vault)).properties.privateEndpointConnections, undefined);
});

test('the limits on size count the lists that are made for an answer', async t => {
  const { store, done } = await fixture(t);
  const size = () => { let low = 1, high = 2 ** 24; while (low < high) { const middle = (low + high) >> 1; if (largerThan(store, middle)) low = middle + 1; else high = middle; } return low; };
  const answered = () => JSON.stringify(graderResources(store)).length;
  const many = Array.from({ length: 200 }, (_, index) => index);
  for (const [name, write] of [
    ['connections', () => done('PUT', endpoint, { ...body(automatic), properties: { ...body(automatic).properties,
      [automatic]: many.map(index => ({ ...body(automatic).properties[automatic][0], name: `c${index}` })) } })],
    ['subnets', () => done('PUT', vnet, { location: 'eastus', properties: { ...space().properties, subnets: [...many.map(index => ({ name: `s${index}`,
      properties: { addressPrefix: `10.0.${100 + (index >> 4)}.${(index & 15) * 16}/28`, description: 'x'.repeat(4096) } })), { name: 'endpoints', properties: { addressPrefix: '10.0.1.0/24' } }] } })],
  ]) {
    const before = [size(), answered()];
    await write();
    const counted = size() - before[0], added = answered() - before[1];
    const listed = JSON.stringify(graderResources(store), null, 2).length;
    assert.ok(listed < store.records.used, `${name}: ${listed} bytes in a list, ${store.records.used} counted as stored`);
    // The answer has quotes and separators, which are not counted.
    assert.ok(added < 1.4 * counted, `${name}: ${added} characters, ${counted} counted`);
  }
});

test('a Standard gateway can acquire and release a public address', async t => {
  const { call, done, ready } = await fixture(t);
  const gateway = network('natGateways/empty'), id = network('publicIPAddresses/out');
  const body = { location: 'northeurope', properties: { idleTimeoutInMinutes: 4 }, sku: { name: 'Standard' }, tags: {} };
  await done('PUT', id, { ...body, properties: { publicIPAllocationMethod: 'Static' } });
  await ready(id);
  for (const publicIpAddresses of [undefined, [{ id }], undefined]) {
    await done('PUT', gateway, { ...body, properties: { ...body.properties, publicIpAddresses } });
    await ready(gateway);
    if (publicIpAddresses) assert.equal((await call('PUT', gateway, { ...body, zones: ['1'] })).status, 501);
    const { properties } = await done('GET', gateway);
    assert.equal(properties.idleTimeoutInMinutes, 4);
    assert.deepEqual(properties.publicIpAddresses ?? [], publicIpAddresses ?? []);
  }
});

test('a Standard NAT gateway checks and releases each public IP', async t => {
  const { call, done, ready } = await fixture(t);
  const gateway = network('natGateways/nat'), other = network('natGateways/other');
  const [a, b] = ['a', 'b'].map(name => network(`publicIPAddresses/${name}`));
  const standard = { location: 'eastus', sku: { name: 'Standard' } };
  const nat = (...ids) => ({ ...standard, properties: { publicIpAddresses: ids.map(id => ({ id })) } });
  for (const id of [a, b]) {
    await done('PUT', id, { ...standard, properties: { publicIPAllocationMethod: 'Static' } });
    await ready(id);
  }
  await done('PUT', gateway, nat(a, b));
  await ready(gateway);
  for (const id of [a, b]) assert.equal((await done('GET', id)).properties.natGateway.id, gateway);
  for (const scope of [group, `/subscriptions/${subscriptionId}`]) {
    const { value } = await done('GET', `${scope}/providers/Microsoft.Network/publicIPAddresses`);
    assert.deepEqual(value.map(ip => ip.properties.natGateway.id), [gateway, gateway]);
  }
  assert.equal((await call('DELETE', b)).status, 501);
  assert.equal((await done('PUT', b, await done('GET', b))).properties.natGateway.id, gateway);
  await ready(b);
  const missing = await call('PUT', gateway, nat(a, network('publicIPAddresses/missing')));
  assert.deepEqual([missing.status, missing.body.error.code], [404, 'NotFound']);
  assert.deepEqual((await done('GET', gateway)).properties.publicIpAddresses, [{ id: a }, { id: b }]);
  await done('PUT', gateway, nat(a));
  await ready(gateway);
  assert.deepEqual((await done('GET', gateway)).properties.publicIpAddresses, [{ id: a }]);
  assert.equal((await done('GET', b)).properties.natGateway, undefined);
  const detached = await done('PUT', b, { ...standard, properties: { publicIPAllocationMethod: 'Static' } });
  assert.equal(detached.properties.natGateway, undefined);
  await ready(b);
  const read = await done('GET', gateway);
  await done('PUT', gateway, { ...read, properties: { ...read.properties, resourceGuid: 'sent', subnets: [], publicIpAddressesV6: [] } });
  await ready(gateway);
  assert.deepEqual(await done('GET', gateway), read);
  assert.equal((await call('PUT', gateway, { ...read, properties: { ...read.properties, publicIpAddressesV6: [{ id: b }] } })).status, 501);
  await done('PUT', other, nat(b));
  await ready(other);
  for (const second of [a, b]) {
    const refused = await call('PUT', gateway, nat(a, second));
    assert.deepEqual([refused.status, refused.body.error.code], [501, 'GlobalStackNatConfigurationNotSupported']);
  }
});
