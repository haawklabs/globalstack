import assert from 'node:assert/strict';
import test from 'node:test';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';

function check(properties, overrides = {}, validationLevel = 'Provider') {
  const gateway = { type: 'Microsoft.Network/virtualNetworkGateways', apiVersion: '2024-05-01',
    name: 'edge', location: 'westus2', properties: { ...vpn, ...properties }, ...overrides };
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [gateway] };
  const result = validateDeployment({ subscriptionId: localIdentity.subscriptionId,
    deploymentName: 'check', resourceGroupName: 'apps',
    body: { properties: { mode: 'Incremental', template, validationLevel } } });
  if (result.status === 200) return 'Succeeded';
  const { error } = result.body;
  return error.code === 'InvalidTemplateDeployment' ? error.details[0].code : error.code;
}

test('gateway preflight checks version, location and resource name', () => {
  assert.equal(check({}, { apiVersion: '2023-09-01' }), 'Succeeded');
  for (const location of [undefined, null, '']) {
    assert.equal(check({}, { apiVersion: api, location }), 'LocationRequired');
  }
  assert.equal(check({}, { location: 'global' }), 'LocationNotAvailableForResourceType');
  assert.equal(check({}, { name: 'a'.repeat(80) }), 'Succeeded');
  assert.equal(check({}, { name: '_edge' }), 'InvalidResourceName');
  assert.equal(check({}, { name: 'edge.' }), 'InvalidResourceNameTrailingCharacters');
});

test('gateway preflight checks SKU fields and enum values on mixed-case resources', () => {
  const mixed = { type: 'microsoft.network/VirtualNetworkGateways' };
  assert.equal(check({ sku: { name: 'VpnGw5AZ' }, gatewayType: 'vpn' }, mixed), 'Succeeded');
  for (const properties of [{ gatewayType: 'LocalGateway' }, { vpnType: 'bad' }, { vpnGatewayGeneration: 'Generation3' },
    { sku: { tier: 'VpnGw6' } }, { sku: { name: 'Unknown' } }]) {
    assert.equal(check(properties, mixed), 'InvalidRequestFormat');
    assert.equal(check(properties, mixed, 'Template'), 'Succeeded');
  }
});

test('gateway preflight distinguishes absent and incorrectly named subnets', () => {
  const withSubnet = subnet => check({ ipConfigurations: [{ name: 'ip', properties: { subnet, publicIPAddress: { id: ip('one') } } }] });
  assert.equal(withSubnet(null), 'SubnetIsRequired');
  assert.equal(withSubnet({}), 'SubnetIsRequired');
  const id = name => "[resourceId('Microsoft.Network/virtualNetworks/subnets','missing','" + name + "')]";
  assert.equal(withSubnet({ id: id('default') }), 'SubnetNameMustBeGatewaySubnet');
  assert.equal(withSubnet({ id: id('GatewaySubnet') }), 'Succeeded');
});

test('gateway validation checks literal reference formats and defers runtime IDs', async () => {
  const { call } = await gatewayFixture();
  const runtime = "[reference(resourceId('Microsoft.Network/virtualNetworkGateways','source'),'2024-05-01','Full').id]";
  for (const [field, id] of [['publicIPAddress', 'bad'], ['publicIPAddress', ''], ['subnet', 'x/GatewaySubnet']]) {
    const entry = config('one');
    entry.properties[field].id = id;
    const properties = { ...vpn, ipConfigurations: [entry] };
    const result = await call('PUT', gateway, { location, properties }, api);
    assert.equal(result.status, 400);
    assert.equal(check(properties), result.body.error.code);
    entry.properties[field].id = runtime;
    assert.equal(check(properties), 'Succeeded');
  }
});

test('gateway validation and PUT reject literal references in another subscription', async () => {
  const { call } = await gatewayFixture();
  for (const field of ['subnet', 'publicIPAddress']) {
    const entry = config('one');
    entry.properties[field].id = entry.properties[field].id.replace(localIdentity.subscriptionId, crypto.randomUUID());
    const properties = { ...vpn, ipConfigurations: [entry] };
    assert.equal(check(properties), 'InvalidResourceReference');
    const result = await call('PUT', gateway, { location, properties }, api);
    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, 'InvalidResourceReference');
  }
});

test('gateway validation and PUT reject unsupported identities', async () => {
  const withIdentity = type => check({}, { identity: { type } });
  const { call } = await gatewayFixture();
  const refused = await call('PUT', gateway, { location, properties: vpn, identity: { type: 'UserAssigned' } }, api);
  assert.equal(refused.status, 400);
  assert.equal(withIdentity('UserAssigned'), refused.body.error.code);
  assert.equal(withIdentity('None'), 'Succeeded');
  assert.equal((await call('PUT', gateway, { location, properties: vpn, identity: { type: 'None' } }, api)).status, 201);
  assert.equal(withIdentity('SystemAssigned'), 'CannotSetResourceIdentity');
  assert.equal(withIdentity('Other'), 'InvalidTemplate');
  assert.equal(withIdentity(16), 'VpnGatewaySupportsUserAssignedIdentityTypeOnly');
});

test('gateway preflight checks literal IP allocation even when other properties depend on runtime values', () => {
  const gatewayType = "[reference(resourceId('Microsoft.Network/virtualNetworkGateways','source'),'2024-05-01').gatewayType]";
  assert.equal(check({ gatewayType }), 'Succeeded');
  const ipConfigurations = [config('one')];
  ipConfigurations[0].properties.privateIPAllocationMethod = 'Other';
  assert.equal(check({ gatewayType, ipConfigurations }), 'InvalidRequestFormat');
});

test('gateway template validation checks literal fields alongside deferred expressions', () => {
  const runtime = "[reference(resourceId('Microsoft.Network/virtualNetworkGateways','source'),'2023-09-01').enableBgp]";
  const version = { apiVersion: api };
  for (const apiVersion of [api, '2023-11-01', '2024-01-01', '2024-05-01']) {
    assert.equal(check({ enableBgp: 'x' }, { apiVersion }), 'InvalidRequestFormat');
    assert.equal(check({ enableBgp: runtime }, { apiVersion }), 'Succeeded');
  }
  assert.equal(check({ enableBgp: runtime, activeActive: 'x' }, version), 'InvalidRequestFormat');
  assert.equal(check({ enableBgp: runtime, customRoutes: {} }, version), 'InvalidRequestFormat');
  for (const field of ['vpnClientConfiguration', 'other']) {
    assert.equal(check({ [field]: { radiusServerSecret: runtime } }, version), 'InvalidRequestFormat');
  }
  assert.equal(check({ other: runtime }, version), 'InvalidRequestFormat');
  for (const vpnClientProtocols of [runtime, [runtime, 'IkeV2']]) assert.equal(check({ vpnClientConfiguration: { vpnClientProtocols } }, version), 'Succeeded');
  assert.equal(check({ vpnClientConfiguration: { vpnClientProtocols: [runtime, 'other'] } }, version), 'InvalidRequestFormat');
  assert.equal(check({ vpnClientConfiguration: { vpnClientProtocols: runtime, radiusServers: ['x'] } }, version), 'InvalidRequestFormat');
});

test('gateway preflight enforces Template-level identity and trailing name checks and defers runtime identities', () => {
  const runtime = "[reference(resourceId('Microsoft.Network/virtualNetworkGateways', 'source'), '2024-05-01', 'Full').identity.type]";
  assert.equal(check({}, { identity: null }), 'Succeeded');
  assert.equal(check({}, { identity: { type: runtime } }), 'Succeeded');
  assert.equal(check({}, { identity: { type: 'SystemAssigned' } }, 'Template'), 'CannotSetResourceIdentity');
  assert.equal(check({}, { name: 'edge.' }, 'Template'), 'InvalidResourceNameTrailingCharacters');
});

const group = `/subscriptions/${localIdentity.subscriptionId}/resourceGroups/vpn`;
const network = group + '/providers/Microsoft.Network';
const gateway = network + '/virtualNetworkGateways/edge';
const vnet = network + '/virtualNetworks/vnet';
const subnet = vnet + '/subnets/GatewaySubnet';
const api = '2023-09-01', location = 'westus2';
const ip = name => network + '/publicIPAddresses/' + name;
const config = (name, id = subnet) => ({ name, properties: { subnet: { id }, publicIPAddress: { id: ip(name) } } });
const vpn = { gatewayType: 'Vpn', vpnType: 'RouteBased', sku: { name: 'VpnGw1AZ', tier: 'VpnGw1AZ' },
  ipConfigurations: [config('one')] };

async function gatewayFixture() {
  const store = new ResourceStore(), send = createReplayTransport({ store });
  const call = (method, path, body, version) => send(method, version ? path + '?api-version=' + version : path, body);
  const ok = async (...args) => {
    const result = await call(...args);
    assert.ok(result.status < 300, JSON.stringify(result.body));
    return result;
  };
  await ok('PUT', group, { location }, '2021-04-01');
  await ok('PUT', vnet, { location, properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] },
    subnets: ['app', 'GatewaySubnet'].map((name, index) => ({ name, properties: { addressPrefix: `10.0.${index}.0/27` } })) } }, api);
  for (const name of ['one', 'two']) await ok('PUT', ip(name), { location, sku: { name: 'Standard' },
    zones: ['1', '2', '3'], properties: { publicIPAllocationMethod: 'Static' } }, api);
  return { store, call, ok };
}

test('gateway write refusals preserve resources and resolve missing subnets before checking their names', async () => {
  const { call, store } = await gatewayFixture();
  const before = structuredClone([...store.resources]);
  for (const [input, code] of [
    [{ ipConfigurations: [config('one', vnet + '/subnets/app')] }, 'SubnetNameMustBeGatewaySubnet'],
    [{ ipConfigurations: [config('one', subnet + 'Missing')] }, 'InvalidResourceReference'],
    [{ ipConfigurations: [config('missing')] }, 'InvalidResourceReference'],
    ...['.', '..'].map(name => [{ ipConfigurations: [{ ...config('one'), name }] }, 'InvalidRequestFormat']),
    [{ sku: { name: 'x', tier: 'x' } }, 'InvalidRequestFormat'],
    [{ sku: { name: 'VpnGw1AZ', tier: 'VpnGw2AZ' } }, 'InvalidGatewaySkuSpecified'],
    [{ gatewayType: 'x' }, 'InvalidRequestFormat'], [{ vpnType: 'x' }, 'InvalidRequestFormat'],
    [{ ipConfigurations: [] }, 'PublicIpWithBasicSkuNotAllowedOnVPNGateways'],
    [{ ipConfigurations: 'x' }, 'PublicIpWithBasicSkuNotAllowedOnVPNGateways'],
    [{ activeActive: true }, 'ActiveActiveGatewayMustHaveExactlyTwoIpConfigurations'],
    [{ sku: { name: 'VpnGw1' } }, 'NonAzSkusNotAllowedForVPNGateway'],
    [{ enableBgp: 'x' }, 'InvalidRequestFormat'], [{ ipConfigurations: [null] }, 'InvalidRequestFormat'],
  ]) {
    const result = await call('PUT', gateway, { location, properties: { ...vpn, ...input } }, api);
    assert.equal(result.status, 400, JSON.stringify(result.body));
    assert.equal(result.body.error.code, code);
  }
  assert.equal((await call('PUT', gateway, { properties: vpn }, api)).body.error.code, 'LocationRequired');
  for (const body of [{ toJSON: () => null }, [], { location, properties: 'x' }]) assert.equal((await call('PUT', gateway, body, api)).status, 400);
  for (const input of [{ location: 12 }, { tags: 'x' }, { tags: { a: { x: 1 } } }, { properties: { ...vpn, bgpSettings: [] } },
    { '': 1 }, { properties: { ...vpn, '': 1 } }, { properties: { ...vpn, gatewayType: { toString: 1 } } },
    { properties: { ...vpn, gatewayType: [] } }, { properties: { ...vpn, sku: { name: {} } } }]) {
    const result = await call('PUT', gateway, { location, properties: vpn, ...input }, api);
    assert.equal(result.status, 400, JSON.stringify(input));
  }
  for (const method of ['GET', 'PATCH']) {
    const result = await call(method, gateway, method === 'PATCH' ? { properties: {} } : undefined, api);
    assert.equal(result.status, 404, method);
    assert.equal(result.body.error.code, 'ResourceNotFound');
  }
  assert.deepEqual([...store.resources], before);
  for (const type of ['localNetworkGateways', 'connections']) {
    assert.equal((await call('PUT', network + '/' + type + '/edge', { location, properties: {} }, api)).status, 501);
  }
});

test('direct and inline GatewaySubnet writes fall back to addressPrefixes for an empty addressPrefix', async () => {
  const properties = { addressPrefix: '', addressPrefixes: ['10.0.1.0/27'] };
  for (const [path, body] of [
    [subnet, { properties }],
    [vnet, { location, properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: [{ name: 'GatewaySubnet', properties }] } }],
  ]) {
    const { ok, call } = await gatewayFixture();
    await ok('PUT', path, body, api);
    await ok('PUT', gateway, { location, properties: vpn }, api);
    await ok('PUT', path, body, api);
    const nic = await call('PUT', network + '/networkInterfaces/nic', { location, properties: { ipConfigurations: [{ properties: { subnet: { id: subnet } } }] } }, api);
    assert.equal(nic.status, path === subnet ? 400 : 201);
    assert.equal((await ok('GET', gateway, undefined, api)).body.properties.bgpSettings.bgpPeeringAddress, '10.0.1.30');
  }
});

test('a gateway requires a GatewaySubnet with a usable IPv4 range', async () => {
  const { ok, call, store } = await gatewayFixture();
  await ok('PUT', vnet, { location, properties: { addressSpace: { addressPrefixes: ['fd00::/48'] },
    subnets: [{ name: 'GatewaySubnet', properties: { addressPrefix: 'fd00::/64' } }] } }, api);
  const before = structuredClone([...store.resources]);
  const result = await call('PUT', gateway, { location, properties: vpn }, api);
  assert.equal(result.status, 501, JSON.stringify(result.body));
  assert.match(result.body.error.message, /IPv4/);
  assert.deepEqual([...store.resources], before);
});

test('a stored Standard dynamic public IP cannot attach to a VPN gateway', async () => {
  const { ok, call, store } = await gatewayFixture();
  const properties = { sku: { name: 'Standard' }, publicIPAllocationMethod: 'Dynamic' };
  const address = await ok('PUT', ip('one'), { location, properties }, api);
  assert.equal(address.body.sku.name, 'Standard');
  assert.equal(address.body.properties.publicIPAllocationMethod, 'Dynamic');
  const before = structuredClone([...store.resources]);
  const result = await call('PUT', gateway, { location, properties: vpn }, api);
  assert.equal(result.status, 501);
  assert.equal(result.body.error.code, 'GlobalStackNetworkShapeNotCaptured');
  assert.deepEqual([...store.resources], before);
});

test('VPN and ExpressRoute can share GatewaySubnet with distinct addresses', async () => {
  const { ok, call, store } = await gatewayFixture();
  await ok('PUT', gateway, { location, properties: vpn }, api);
  const properties = { gatewayType: 'ExpressRoute', sku: { name: 'ErGw1AZ' }, ipConfigurations: [{ ...config('two'), id: ip('one') }] };
  const secondGateway = await ok('PUT', gateway + '2', { location, properties }, api);
  const firstPeer = (await ok('GET', gateway, undefined, api)).body.properties.bgpSettings;
  const secondPeer = secondGateway.body.properties.bgpSettings;
  assert.equal(firstPeer.bgpPeeringAddress, '10.0.1.30');
  assert.equal(secondPeer.bgpPeeringAddress, '10.0.1.29');
  assert.notEqual(firstPeer.bgpPeeringAddresses[0].tunnelIpAddresses[0], secondPeer.bgpPeeringAddresses[0].tunnelIpAddresses[0]);
  assert.equal((await ok('GET', subnet, undefined, api)).body.properties.ipConfigurations.length, 2);
  await ok('DELETE', gateway, undefined, api);
  restoreState(store, serializeState(store));
  assert.equal((await ok('GET', gateway + '2', undefined, api)).body.properties.bgpSettings.bgpPeeringAddress, '10.0.1.30');
  const replacement = await ok('PUT', gateway, { location, properties: vpn }, api);
  assert.deepEqual(replacement.body.properties.bgpSettings, firstPeer);
  const second = await call('PUT', gateway + '2', { location, properties: { ...vpn, ipConfigurations: [config('two')] } }, api);
  assert.equal(second.body.error.code, 'MultipleGatewaysOfTypeVpnUseSameVnet');
  await ok('DELETE', gateway, undefined, api);
  const third = await call('PUT', gateway, { location, properties: { ...properties, ipConfigurations: [config('one')] } }, api);
  assert.equal(third.status, 501);
  assert.equal(third.body.error.code, 'GlobalStackNetworkShapeNotCaptured');
});

test('gateways that share a small GatewaySubnet need a host for each configuration', async () => {
  const { ok, call } = await gatewayFixture();
  await ok('PUT', subnet, { properties: { addressPrefix: '10.0.1.0/29' } }, api);
  for (const name of ['three', 'four']) await ok('PUT', ip(name), { location, sku: { name: 'Standard' },
    properties: { publicIPAllocationMethod: 'Static' } }, api);
  const active = [gateway, { location, properties: { ...vpn, activeActive: true, ipConfigurations: [config('one'), config('two')] } }];
  const express = names => [gateway + '2', { location, properties: { gatewayType: 'ExpressRoute', sku: { name: 'ErGw1AZ' },
    ipConfigurations: names.map(name => config(name)) } }];
  for (const [first, second] of [[active, express(['three', 'four'])], [express(['three', 'four']), active]]) {
    await ok('PUT', ...first, api);
    const refused = await call('PUT', ...second, api);
    assert.equal(refused.status, 501);
    assert.match(refused.body.error.message, /address for each IP configuration/);
    await ok('DELETE', first[0], undefined, api);
  }
  await ok('PUT', ...active, api);
  const { bgpSettings } = (await ok('PUT', ...express(['three']), api)).body.properties;
  assert.equal(bgpSettings.bgpPeeringAddress, '10.0.1.4');
});

test('gateway metadata does not change NIC private address allocation', async () => {
  const { ok } = await gatewayFixture();
  const created = await ok('PUT', gateway, { location, properties: vpn }, api);
  const properties = { subnet: { id: subnet }, privateIPAllocationMethod: 'Static',
    privateIPAddress: created.body.properties.bgpSettings.bgpPeeringAddress };
  await ok('PUT', network + '/networkInterfaces/nic', { location, properties: { ipConfigurations: [{ properties }] } }, api);
});

test('replacing VPN with ExpressRoute drops VPN client settings', async () => {
  const { ok } = await gatewayFixture();
  await ok('PUT', gateway, { location, properties: vpn }, api);
  const properties = { gatewayType: 'ExpressRoute', sku: { name: 'ErGw1AZ' }, ipConfigurations: [config('one')] };
  const replaced = await ok('PUT', gateway, { location, properties }, api);
  assert.equal(replaced.body.properties.vpnClientConfiguration, undefined);
  assert.equal((await ok('GET', gateway, undefined, api)).body.properties.vpnClientConfiguration, undefined);
});

test('gateway peers follow a changed GatewaySubnet prefix', async () => {
  const { ok } = await gatewayFixture();
  await ok('PUT', gateway, { location, properties: vpn }, api);
  await ok('PUT', subnet, { properties: { addressPrefix: '10.0.2.0/27' } }, api);
  const { bgpSettings } = (await ok('GET', gateway, undefined, api)).body.properties;
  assert.equal(bgpSettings.bgpPeeringAddress, '10.0.2.30');
  assert.deepEqual(bgpSettings.bgpPeeringAddresses[0].defaultBgpIpAddresses, ['10.0.2.30']);
});

test('Basic VPN accepts a zonal Standard IP and protects both links through a tag update', async () => {
  const { ok, call, store } = await gatewayFixture();
  const properties = { ...vpn, sku: { name: 'Basic', tier: 'Basic' }, activeActive: null, enableBgp: null, bgpSettings: null };
  const created = await ok('PUT', gateway, { location, properties }, api);
  assert.equal(created.status, 201);
  // As captured: a create leaves out the migration status and a single read the client configuration. A list and a tag update have both.
  assert.equal(Object.hasOwn(created.body.properties, 'virtualNetworkGatewayMigrationStatus'), false);
  const p = { ...created.body.properties, virtualNetworkGatewayMigrationStatus: { state: 'None', phase: 'None', errorMessage: '' } };
  const { vpnClientConfiguration, ...single } = p, id = gateway + '/ipConfigurations/one';
  assert.equal(p.ipConfigurations[0].id, id);
  assert.ok(p.ipConfigurations[0].etag);
  assert.equal(p.bgpSettings.asn, 65515);
  assert.equal(p.bgpSettings.bgpPeeringAddress, '10.0.1.30');
  const [peer] = p.bgpSettings.bgpPeeringAddresses;
  assert.equal(peer.ipconfigurationId, id);
  assert.deepEqual(peer.defaultBgpIpAddresses, ['10.0.1.30']);
  assert.deepEqual(peer.tunnelIpAddresses, [(await ok('GET', ip('one'), undefined, api)).body.properties.ipAddress]);
  assert.deepEqual(p.vpnClientConfiguration.vpnClientProtocols, ['OpenVPN', 'IkeV2']);
  assert.equal(p.sku.capacity, 2);
  assert.equal(p.activeActive, false);
  assert.equal(p.enableBgp, false);
  assert.equal(p.vpnGatewayGeneration, 'Generation1');
  const read = async path => (await ok('GET', path, undefined, api)).body;
  restoreState(store, serializeState(store));
  const address = await read(ip('one'));
  assert.equal(address.properties.ipConfiguration.id, id);
  await ok('PUT', ip('one'), address, api);
  assert.deepEqual((await read(subnet)).properties.ipConfigurations, [{ id }]);
  assert.equal((await call('DELETE', ip('one'), undefined, api)).body.error.code, 'PublicIPAddressCannotBeDeleted');
  const ready = await read(gateway);
  assert.deepEqual(ready.properties, single);
  const listed = (await read(network + '/virtualNetworkGateways')).value;
  assert.deepEqual(listed.map(item => item.id), [gateway]);
  assert.deepEqual(listed[0].properties, p);
  ready.properties.vpnClientConfiguration = { ...vpnClientConfiguration, radiusServerAddress: null };
  assert.deepEqual((await ok('PUT', gateway, ready, api)).body.properties, { ...p, ipConfigurations: (await read(gateway)).properties.ipConfigurations });
  for (const [name, code] of [['one', 'PublicIPAddressInUse'], ['two', 'MultipleGatewaysOfTypeVpnUseSameVnet']]) {
    const result = await call('PUT', gateway + '2', { location, properties: { ...vpn, ipConfigurations: [config(name)] } }, api);
    assert.equal(result.body.error.code, code);
    if (name === 'one') assert.equal(result.body.error.message, `Resource ${id.replace('edge', 'edge2')} is referencing public IP address ${
      ip(name)} that is already allocated to resource ${id}.`);
  }
  assert.equal((await call('PATCH', gateway, { properties: {} }, api)).body.error.code, 'OnlyTagsSupportedForPatch');
  const patched = (await ok('PATCH', gateway, { tags: { a: '1' } }, api)).body;
  assert.notEqual(patched.etag, ready.etag);
  assert.equal((await read(gateway)).etag, patched.etag);
  assert.deepEqual(patched.tags, { a: '1' });
  assert.deepEqual((await read(gateway)).tags, patched.tags);
  assert.equal(patched.properties.provisioningState, 'Succeeded');
  assert.equal(patched.properties.ipConfigurations[0].properties.provisioningState, 'Succeeded');
  assert.deepEqual(patched.properties.vpnClientConfiguration, vpnClientConfiguration);
  assert.deepEqual(patched.properties.virtualNetworkGatewayMigrationStatus, p.virtualNetworkGatewayMigrationStatus);
  assert.equal(Object.hasOwn((await read(gateway)).properties, 'vpnClientConfiguration'), false);
  assert.deepEqual(patched.properties.bgpSettings, p.bgpSettings);
  assert.ok(p.resourceGuid);
  assert.equal(ready.properties.resourceGuid, p.resourceGuid);
  assert.equal((await call('DELETE', subnet, undefined, api)).body.error.code, 'InUseSubnetCannotBeDeleted');
  await ok('DELETE', gateway, undefined, api);
  assert.equal((await ok('DELETE', gateway, undefined, api)).status, 204);
  assert.equal((await read(ip('one'))).properties.ipConfiguration, undefined);
  assert.equal((await read(subnet)).properties.ipConfigurations, undefined);
  await ok('DELETE', subnet, undefined, api);
  await ok('DELETE', ip('one'), undefined, api);
});

test('gateway deployment, reference and export share registration and release replaced links', async () => {
  const { ok, call, store } = await gatewayFixture();
  const deployment = group + '/providers/Microsoft.Resources/deployments/gateway';
  const version = '2022-09-01';
  const resource = { type: 'Microsoft.Network/virtualNetworkGateways', apiVersion: '2024-05-01', name: 'edge', location,
    properties: { ...vpn, activeActive: true, ipConfigurations: [config('one'), config('two')] } };
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [resource], outputs: { asn: { type: 'int',
      value: "[reference(resourceId('Microsoft.Network/virtualNetworkGateways','edge'),'2024-05-01').bgpSettings.asn]" } } };
  const body = { properties: { mode: 'Incremental', template } };
  resource.apiVersion = '2023-09-02';
  const invalid = await call('POST', deployment + '/validate', body, version);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, 'NoRegisteredProviderFound');
  resource.apiVersion = '2024-05-01';
  resource.properties.vpnClientConfiguration = { radiusServerSecret: crypto.randomUUID() };
  const rejected = await call('POST', deployment + '/validate', body, version);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error.details[0].code, 'InvalidRequestFormat');
  await ok('PUT', deployment + '-invalid', body, version);
  const failed = (await ok('GET', deployment + '-invalid', undefined, version)).body.properties;
  assert.equal(failed.provisioningState, 'Failed');
  assert.equal(failed.error.details[0].code, 'InvalidRequestFormat');
  assert.equal((await call('GET', gateway, undefined, api)).status, 404);
  Object.assign(resource, { condition: true, dependsOn: [], metadata: {} }).properties.vpnClientConfiguration = null;
  await ok('PUT', deployment, body, version);
  const result = (await ok('GET', deployment, undefined, version)).body.properties;
  assert.equal(result.provisioningState, 'Succeeded', JSON.stringify(result.error));
  assert.equal(result.outputs.asn.value, 65515);
  assert.deepEqual((await ok('POST', deployment + '/exportTemplate', {}, version)).body.template, template);
  assert.equal((await ok('GET', subnet, undefined, api)).body.properties.ipConfigurations.length, 2);
  await ok('PUT', gateway, { location, properties: { ...vpn, vpnType: 'PolicyBased', sku: { name: 'Basic' } } }, api);
  await ok('DELETE', ip('two'), undefined, api);
  const lock = gateway + '/providers/Microsoft.Authorization/locks/protect';
  await ok('PUT', lock, { properties: { level: 'CanNotDelete' } }, '2016-09-01');
  assert.equal((await call('DELETE', gateway, undefined, api)).body.error.code, 'ScopeLocked');
  await ok('DELETE', lock, undefined, '2016-09-01');
  await ok('DELETE', gateway, undefined, api);
  await ok('PUT', gateway, { location, properties: { gatewayType: 'ExpressRoute', sku: { name: 'ErGw1AZ' },
    ipConfigurations: [config('one')] } }, api);
  await ok('DELETE', group, undefined, '2021-04-01');
  assert.equal(store.resources.has(gateway.toLowerCase()), false);
});

test('a gateway in another group prevents removal of its network and addresses', async () => {
  const { ok, call, store } = await gatewayFixture();
  const external = group + '-edge';
  await ok('PUT', external, { location }, '2021-04-01');
  await ok('PUT', gateway.replace(group, external), { location, properties: vpn }, '2024-05-01');
  assert.equal((await call('DELETE', vnet, undefined, api)).body.error.code, 'InUseSubnetCannotBeDeleted');
  const replacement = { location, properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: [] } };
  assert.equal((await call('PUT', vnet, replacement, api)).body.error.code, 'InUseSubnetCannotBeDeleted');
  assert.equal((await call('DELETE', group, undefined, '2021-04-01')).status, 400);
  assert.ok(store.resources.has(subnet.toLowerCase()));
  await ok('DELETE', external, undefined, '2021-04-01');
  await ok('DELETE', group, undefined, '2021-04-01');
});

test('policy denial leaves gateway links and tags unchanged', async () => {
  const { ok, call, store } = await gatewayFixture();
  await ok('PUT', gateway, { location, properties: vpn }, api);
  const authorization = `/subscriptions/${localIdentity.subscriptionId}/providers/Microsoft.Authorization`;
  const policyDefinitionId = authorization + '/policyDefinitions/no-gateway';
  const policyRule = { if: { field: 'type', equals: 'Microsoft.Network/virtualNetworkGateways' }, then: { effect: 'deny' } };
  await ok('PUT', policyDefinitionId, { properties: { mode: 'All', policyRule } }, '2023-04-01');
  await ok('PUT', authorization + '/policyAssignments/no-gateway', { properties: { policyDefinitionId } }, '2023-04-01');
  const before = structuredClone([...store.resources]);
  for (const [method, body] of [['PATCH', { tags: { denied: 'yes' } }],
    ['PUT', { location, properties: { ...vpn, ipConfigurations: [config('two')] } }]]) {
    const result = await call(method, gateway, body, api);
    assert.equal(result.status, 403);
    assert.equal(result.body.error.code, 'RequestDisallowedByPolicy');
  }
  assert.deepEqual([...store.resources], before);
});

test('gateway writes reject unsupported configuration and malformed BGP fields without storing them', async () => {
  const { call, ok, store } = await gatewayFixture();
  const before = structuredClone([...store.resources]);
  const secret = crypto.randomUUID();
  for (const input of [
    { gatewayType: { radiusServerSecret: secret } },
    { vpnClientConfiguration: { radiusServerSecret: secret } }, { vpnClientConfiguration: 'bad' },
    { customRoutes: {} }, { natRules: [{ name: 'rule' }] }, { vpnPolicyGroups: [] }, { enablePrivateIpAddress: 1 },
    { sku: { ...vpn.sku, capacity: '2' } }, { bgpSettings: { bgpPeeringAddress: 1 } },
    ...[{ ipconfigurationId: gateway + '/ipConfigurations/one', customBgpIpAddresses: ['169.254.21.1'] },
      { customBgpIpAddresses: 7 }, { defaultBgpIpAddresses: [1] }, { tunnelIpAddresses: {} },
      { ipconfigurationId: false }].map(entry => ({ bgpSettings: { bgpPeeringAddresses: [entry] } })),
  ]) {
    const result = await call('PUT', gateway, { location, properties: { ...vpn, ...input } }, api);
    assert.equal(result.status, 400);
    assert.equal(JSON.stringify(result.body).includes(secret), false);
    if (input.gatewayType) assert.match(result.body.error.details[0].message, /Path 'properties.gatewayType'/);
  }
  assert.equal((await call('PUT', gateway, { location, extendedLocation: {}, properties: vpn }, api)).status, 400);
  assert.deepEqual([...store.resources], before);
  assert.equal((await call('GET', gateway, undefined, api)).status, 404);
  assert.deepEqual((await ok('GET', network + '/virtualNetworkGateways', undefined, api)).body.value, []);
  await ok('PUT', gateway, { location, extendedLocation: null, properties: { ...vpn, vpnClientConfiguration: null,
    customRoutes: null, natRules: null, bgpSettings: { bgpPeeringAddresses: [{ customBgpIpAddresses: null }] } } }, api);
});

test('a NIC public IP reference to a subnet does not make the NIC a gateway', async () => {
  const { ok } = await gatewayFixture();
  const entry = config('one', vnet + '/subnets/app');
  entry.properties.publicIPAddress.id = subnet;
  entry.publicIPAddress = { id: ip('one') };
  const nic = [network + '/networkInterfaces/nic', { location, properties: { ipConfigurations: [entry] } }];
  await ok('PUT', ...nic, api);
  await ok('PUT', gateway, { location, properties: vpn }, api);
  await ok('PUT', ...nic, api);
});

test('top-level load balancer frontends retain their existing reference checks', async () => {
  const { ok } = await gatewayFixture();
  const frontendIPConfigurations = [{ name: 'public', properties: { publicIPAddress: { id: ip('missing') } } }];
  await ok('PUT', network + '/loadBalancers/front', { location, sku: { name: 'Standard' }, frontendIPConfigurations }, api);
});

test('a VPN gateway cannot share a public IP with an application gateway, load balancer, NAT gateway or NIC', async () => {
  const lb = [network + '/loadBalancers/front', { location, sku: { name: 'Standard' }, properties: { frontendIPConfigurations: [
    { name: 'public', properties: { publicIPAddress: { id: ip('one') } } },
  ] } }];
  const mixed = structuredClone(lb);
  mixed[1].properties.frontendIPConfigurations[0] = {
    name: 'public', publicIPAddress: { id: ip('one') },
    properties: { subnet: { id: vnet + '/subnets/app' }, publicIPAddress: { id: null } },
  };
  const both = structuredClone(lb);
  both[1].properties.frontendIPConfigurations[0].publicIPAddress = { id: ip('one') };
  both[1].properties.frontendIPConfigurations[0].properties.publicIPAddress.id = ip('two');
  const topLevel = [lb[0], { location, sku: { name: 'Standard' }, properties: { frontendIPConfigurations: null, publicIpAddresses: [] },
    frontendIPConfigurations: lb[1].properties.frontendIPConfigurations }];
  const unnamed = structuredClone(topLevel);
  unnamed[1].frontendIPConfigurations[0].name = { toString: 1 };
  const nic = [network + '/networkInterfaces/nic', { location, properties: { ipConfigurations: [config('one', vnet + '/subnets/app')] } }];
  const trailing = structuredClone(nic);
  trailing[1].properties.ipConfigurations[0].properties.publicIPAddress.id = ip('ONE') + '/';
  const id = network + '/applicationGateways/front';
  const app = [id, { location, properties: {
    sku: { name: 'Standard_v2', tier: 'Standard_v2', capacity: 1 },
    gatewayIPConfigurations: [{ name: 'config', properties: { subnet: { id: vnet + '/subnets/app' } } }],
    frontendIPConfigurations: [{ name: 'inner', properties: { publicIPAddress: { id: ip('one') } } }],
    frontendPorts: [{ name: 'http', properties: { port: 80 } }], backendAddressPools: [{ name: 'backend' }],
    backendHttpSettingsCollection: [{ name: 'http', properties: { port: 80, protocol: 'Http' } }],
    httpListeners: [{ name: 'http', properties: { frontendIPConfiguration: { id: id + '/frontendIPConfigurations/inner' }, frontendPort: { id: id + '/frontendPorts/http' }, protocol: 'Http' } }],
    requestRoutingRules: [{ name: 'all', properties: { ruleType: 'Basic', priority: 10, httpListener: { id: id + '/httpListeners/http' },
      backendAddressPool: { id: id + '/backendAddressPools/backend' }, backendHttpSettings: { id: id + '/backendHttpSettingsCollection/http' } } }],
  } }];
  const nat = [network + '/natGateways/out', { location, sku: { name: 'Standard' }, properties: {
    publicIpAddresses: [{ id: ip('one') }],
  } }];
  const gw = [gateway, { location, properties: vpn }];
  for (const [first, second] of [[gw, lb], [lb, gw], [nic, gw], [gw, nic], [trailing, gw], [gw, trailing],
    [mixed, gw], [gw, mixed], [topLevel, gw], [gw, topLevel], [unnamed, gw], [gw, unnamed], [both, gw], [gw, both], [app, gw], [gw, app], [nat, gw], [gw, nat]]) {
    const { call, ok, store } = await gatewayFixture();
    await ok('PUT', ...first, api);
    const before = structuredClone([...store.resources]);
    const result = await call('PUT', ...second, api);
    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, 'PublicIPAddressInUse');
    assert.deepEqual([...store.resources], before);
    await ok('DELETE', first[0], undefined, api);
    await ok('PUT', ...second, api);
  }
});

test('a NAT gateway takes only the addresses its own entries name', async () => {
  const { ok } = await gatewayFixture();
  await ok('PUT', network + '/natGateways/out', { location, sku: { name: 'Standard' },
    properties: { publicIpAddresses: [{ id: ip('two'), publicIPAddress: { id: ip('one') } }] } }, api);
  await ok('PUT', gateway, { location, properties: vpn }, api);
});

test('network tag patches see a deletion while reading the body', async () => {
  const { call, ok, store } = await gatewayFixture();
  await ok('PUT', gateway, { location, properties: vpn }, api);
  for (const path of [gateway, ip('one')]) {
    const [patch] = await Promise.all([
      call('PATCH', path, { tags: { a: '1' } }, api),
      ok('DELETE', path, undefined, api),
    ]);
    assert.equal(patch.status, 404);
    assert.equal(store.resources.has(path.toLowerCase()), false);
  }
});

test('a stored NIC link still prevents NAT attachment but a NIC that left the address cannot block a gateway', async () => {
  const { ok, call, store } = await gatewayFixture();
  const nic = await ok('PUT', network + '/networkInterfaces/nic', { location,
    properties: { ipConfigurations: [config('one', vnet + '/subnets/app')] } }, api);
  const ipConfiguration = { id: nic.body.properties.ipConfigurations[0].id };
  const sku = { name: 'Standard' };
  await ok('PUT', ip('one'), { location, sku, properties: { publicIPAllocationMethod: 'Static', ipConfiguration } }, api);
  restoreState(store, serializeState(store));
  assert.deepEqual((await ok('GET', ip('one'), undefined, api)).body.properties.ipConfiguration, ipConfiguration);
  await ok('PUT', ip('two'), { location, sku, properties: { publicIPAllocationMethod: 'Static', ipConfiguration: { id: { toString: 1 } } } }, api);
  restoreState(store, serializeState(store));
  const result = await call('PUT', network + '/natGateways/out', { location, sku,
    properties: { publicIpAddresses: [{ id: ip('one') }] } }, api);
  assert.equal(result.status, 501);
  assert.match(result.body.error.message, /already attached/);
  assert.equal((await call('PUT', gateway, { location, properties: vpn }, api)).body.error.code, 'PublicIPAddressInUse');
  await ok('PUT', nic.body.id, { location, properties: { ipConfigurations: [config('two', vnet + '/subnets/app')] } }, api);
  assert.deepEqual((await ok('GET', ip('one'), undefined, api)).body.properties.ipConfiguration, ipConfiguration);
  await ok('PUT', gateway, { location, properties: vpn }, api);
});

test('gateway reads omit null fields and preserve explicit false values', async () => {
  const { ok } = await gatewayFixture();
  const entry = config('one');
  entry.properties.privateIPAddress = null;
  entry.properties.subnet.foo = null;
  const properties = { ...vpn, customRoutes: null, foo: null, enableDnsForwarding: false, ipConfigurations: [entry] };
  await ok('PUT', gateway, { location, kind: null, properties }, api);
  const { kind, properties: p } = (await ok('GET', gateway, undefined, api)).body;
  assert.equal(kind, undefined);
  assert.equal(p.customRoutes, undefined);
  assert.equal(p.foo, undefined);
  assert.equal(p.enableDnsForwarding, false);
  assert.equal(p.ipConfigurations[0].properties.privateIPAddress, undefined);
  assert.deepEqual(p.ipConfigurations[0].properties.subnet, { id: subnet });
});
