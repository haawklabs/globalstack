import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { computeFixture, group, scaleSetBody, sub, subnetId } from './compute-fixture.mjs';

const network = `${group}/providers/Microsoft.Network`;
const apiVersion = '2024-05-01';

async function refused(f, path, body, status, code, version = apiVersion) {
  const before = structuredClone([...f.store.resources]);
  const result = await f.call('PUT', `${network}/${path}`, body, version);
  assert.equal(result.status, status);
  assert.equal(result.body.error.code, code);
  assert.deepEqual([...f.store.resources], before);

  const parts = path.split('/');
  const type = parts.filter((_, index) => index % 2 === 0).join('/');
  const name = parts.filter((_, index) => index % 2 === 1).join('/');
  const template = { resources: [{ type: `Microsoft.Network/${type}`, name, apiVersion: version, ...body }] };
  const id = `${group}/providers/Microsoft.Resources/deployments/network`;
  const put = await f.call('PUT', id,
    { properties: { mode: 'Incremental', template } }, '2022-09-01');
  assert.ok([200, 201].includes(put.status));
  assert.equal(put.body.properties.provisioningState, 'Accepted');
  const deployed = await f.call('GET', id, undefined, '2022-09-01');
  assert.equal(deployed.body.properties.provisioningState, 'Failed');
  assert.equal(deployed.body.properties.error.code, 'DeploymentFailed');
  assert.equal(deployed.body.properties.error.details[0].code, code);
  assert.deepEqual([...f.store.resources], before);
  return { error: result.body.error, deploymentStatus: put.status };
}

test('a subnet requires its virtual network', async t => {
  const f = await computeFixture(t);
  await refused(f, 'virtualNetworks/missing/subnets/app', { properties: { addressPrefix: '10.1.0.0/24' } }, 404, 'ResourceNotFound');
});

for (const deploy of [false, true]) {
  test(`virtual network ${deploy ? 'deployment' : 'PUT'} distinguishes omitted and null subnets by API version`, async t => {
    const f = await computeFixture(t);
    const path = `${network}/virtualNetworks/vnet`;
    const id = `${group}/providers/Microsoft.Resources/deployments/network`;
    for (const [version, subnets, kept] of [
      ['2023-11-01', undefined, true], ['2023-09-01', undefined, false],
      ['2023-09-01', null, false], [apiVersion, null, false], ...(deploy ? [[['2023-09-01'], undefined, true], [['2023-09-01'], null, true]] : []),
    ]) {
      await f.ok('PUT', subnetId, { properties: { addressPrefix: '10.0.0.0/24' } }, apiVersion);
      const body = { location: 'westus2', properties: {
        addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets,
      } };
      if (deploy) {
        const template = { resources: [{ type: 'Microsoft.Network/virtualNetworks', name: 'vnet', apiVersion: version, ...body }] };
        await f.ok('PUT', id, { properties: { mode: 'Incremental', template } }, '2022-09-01');
        const result = await f.ok('GET', id, undefined, '2022-09-01');
        assert.equal(result.body.properties.provisioningState, Array.isArray(version) ? 'Failed' : 'Succeeded');
      } else await f.ok('PUT', path, body, version);
      assert.equal((await f.call('GET', subnetId, undefined, apiVersion)).status, kept ? 200 : 404);
    }
  });
}

test('invalid virtual network PUTs leave the network and subnets unchanged', async t => {
  const f = await computeFixture(t);
  const named = `${network}/virtualNetworks/providers`;
  const valid = { location: 'westus2', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] } } };
  await f.ok('PUT', named, { ...valid, properties: { ...valid.properties, subnets: [{ name: 'one', properties: { addressPrefix: '10.0.0.0/24' } }] } }, '2023-11-01');
  const kept = structuredClone([...f.store.resources]);
  for (const version of ['!invalid', '2022-99-99', '2022-01-01-bad']) assert.equal((await f.call('PUT', named, valid, version)).status, 400);
  assert.deepEqual([...f.store.resources], kept);
  const before = structuredClone([...f.store.resources]);
  for (const body of [null, 'invalid', { properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: {} } },
    ...[{ location: 42 }, { tags: [] }, { extendedLocation: 42 }].map(change => ({ location: 'westus2', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] } }, ...change })),
    { location: 'westus2', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, dhcpOptions: 42 } }]) {
    const result = await f.call('PUT', `${network}/virtualNetworks/vnet`, body, '2023-09-01');
    assert.equal(result.status, 400);
    assert.deepEqual([...f.store.resources], before);
  }
});

test('tag PATCH, internal virtual network writes and state reloads preserve subnets', async t => {
  const f = await computeFixture(t);
  const path = `${network}/virtualNetworks/vnet`;
  await f.ok('PATCH', `${path}/providers/Microsoft.Resources/tags/default`, { operation: 'Merge', properties: { tags: { owner: 'team' } } }, '2021-04-01');
  const stored = f.store.resources.get(path.toLowerCase());
  f.store.putResource({ subscriptionId: sub, resourceGroupName: stored.resourceGroupName, capability: capabilityForResourceType(stored.type),
    providerNamespace: 'Microsoft.Network', typePath: 'virtualNetworks/vnet', apiVersion: '2023-09-01', body: { tags: { owner: 'ops' } } });
  assert.equal(f.store.resources.get(path.toLowerCase()).tags.owner, 'ops');
  restoreState(f.store, serializeState(f.store));
  await f.ok('GET', subnetId, undefined, apiVersion);
});

test('interface writes accept unusual locations and deletion uses a safe polling path', async t => {
  const f = await computeFixture(t);
  const id = network + '/networkInterfaces/api';
  const write = location => f.call('PUT', id, { location, properties: {
    ipConfigurations: [{ name: 'ip', properties: { subnet: { id: subnetId } } }] } }, apiVersion);
  for (const location of ['eastus/other', 'operation\tStatuses', { toString: 1 }, '  ', 'a'.repeat(20_000)]) {
    // A write refuses the last two; only a stored interface can have them.
    if (location === '  ' || location.length > 1000) { await write('eastus'); f.store.resources.get(id.toLowerCase()).location = location; }
    else assert.deepEqual((await write(location)).body.location, location);
    restoreState(f.store, serializeState(f.store));
    const deletion = await f.ok('DELETE', id, undefined, apiVersion);
    assert.equal(deletion.status, 200);
    assert.match(deletion.headers.get('location'), /\/locations\/global\//);
    assert.equal((await f.ok('GET', deletion.headers.get('azure-asyncoperation'))).body.status, 'Succeeded');
    assert.equal((await f.ok('GET', deletion.headers.get('location'))).status, 200);
    assert.equal((await f.call('GET', id, undefined, apiVersion)).status, 404);
  }
});

test('a subnet stays in use until its interface is deleted', async t => {
  const f = await computeFixture(t);
  const nic = await f.nic('api');
  const before = structuredClone([...f.store.resources]);
  const blocked = await f.call('DELETE', subnetId, undefined, apiVersion);
  assert.equal(blocked.status, 400);
  assert.equal(blocked.body.error.code, 'InUseSubnetCannotBeDeleted');
  assert.ok(blocked.body.error.message.toLowerCase().includes(nic.body.properties.ipConfigurations[0].id.toLowerCase()));
  assert.deepEqual([...f.store.resources], before);

  const addressSpace = { addressPrefixes: ['10.0.0.0/16'] };
  const replacement = await refused(f, 'virtualNetworks/vnet', { location: 'westus2', properties: { addressSpace, subnets: [] } }, 400, blocked.body.error.code);
  assert.equal(replacement.error.message, blocked.body.error.message);
  assert.equal(replacement.deploymentStatus, 201);
  await refused(f, 'virtualNetworks/vnet', { location: 'westus2', properties: { addressSpace } }, 400, blocked.body.error.code, '2023-09-01');
  await refused(f, 'virtualNetworks/vnet', { location: 'westus2', properties: { addressSpace, subnets: null } }, 400, blocked.body.error.code);

  const deletion = await f.ok('DELETE', nic.body.id, undefined, apiVersion);
  // Recorded from Azure.
  assert.deepEqual([deletion.status, deletion.body, deletion.headers.get('retry-after')], [200, null, '4']);
  const operation = await f.ok('GET', deletion.headers.get('azure-asyncoperation'));
  assert.deepEqual([operation.status, operation.body], [200, { status: 'Succeeded' }]);
  const location = await f.ok('GET', deletion.headers.get('location'));
  assert.deepEqual([location.status, location.headers.get('content-length'), location.body], [200, '4', null]);
  assert.equal((await f.call('DELETE', nic.body.id, undefined, apiVersion)).status, 204);
  assert.equal((await f.ok('DELETE', subnetId, undefined, apiVersion)).status, 202);
});

test('scale sets require enough IPv4 addresses for every instance', async t => {
  const f = await computeFixture(t);
  for (const addressPrefix of ['fd12:3456:789a:5::/64', '10.0.0.0/29']) {
    await f.ok('PUT', `${network}/virtualNetworks/vnet`, { location: 'westus2', properties: {
      addressSpace: { addressPrefixes: ['10.0.0.0/16', 'fd12:3456:789a::/48'] },
      subnets: [{ name: 'default', properties: { addressPrefix } }],
    } }, apiVersion);
    const before = structuredClone([...f.store.resources]);
    const result = await f.call('PUT', f.vmss('workers'), scaleSetBody({ capacity: 4 }));
    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, 'SubnetIsFull');
    assert.deepEqual([...f.store.resources], before);
  }
});

test('static addresses distinguish allocated, reserved and external addresses', async t => {
  const f = await computeFixture(t);
  await f.nic('owner');
  for (const [address, code] of [['10.0.0.4', 'PrivateIPAddressIsAllocated'], ['10.0.0.2', 'PrivateIPAddressInReservedRange'],
    ['10.0.0.255', 'PrivateIPAddressInReservedRange'], ['10.0.1.0', 'PrivateIPAddressNotInSubnet'], ['9.255.255.258', 'PrivateIPAddressNotInSubnet']]) {
    await refused(f, 'networkInterfaces/api', { location: 'westus2', properties: { ipConfigurations: [
      { name: 'primary', properties: { subnet: { id: subnetId }, privateIPAllocationMethod: 'Static', privateIPAddress: address } },
    ] } }, 400, code);
  }
});

test('a body that is not an object is refused before an address, NAT gateway or application gateway is written', async t => {
  const f = await computeFixture(t);
  await f.ok('PUT', `${network}/publicIPAddresses/kept`, { location: 'westus2', properties: { publicIPAllocationMethod: 'Static' } }, apiVersion);
  const before = structuredClone([...f.store.resources]);
  for (const path of ['publicIPAddresses/kept', 'publicIPAddresses/new', 'natGateways/new', 'applicationGateways/new']) {
    for (const body of [null, [], 'text', 5]) {
      const { status, body: { error } } = await f.call('PUT', `${network}/${path}`, body, apiVersion);
      assert.deepEqual([status, error.code], [400, 'InvalidRequestFormat'], `${path} ${JSON.stringify(body)}`);
    }
  }
  assert.deepEqual([...f.store.resources], before);
});
