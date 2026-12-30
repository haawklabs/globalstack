import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeFixture, group, scaleSetBody, subnetId } from './compute-fixture.mjs';

const network = `${group}/providers/Microsoft.Network`;
const apiVersion = '2024-05-01';

async function refused(f, path, body, status, code) {
  const before = structuredClone([...f.store.resources]);
  const result = await f.call('PUT', `${network}/${path}`, body, apiVersion);
  assert.equal(result.status, status);
  assert.equal(result.body.error.code, code);
  assert.deepEqual([...f.store.resources], before);

  const parts = path.split('/');
  const type = parts.filter((_, index) => index % 2 === 0).join('/');
  const name = parts.filter((_, index) => index % 2 === 1).join('/');
  const template = { resources: [{ type: `Microsoft.Network/${type}`, name, apiVersion, ...body }] };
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

test('a subnet stays in use until its interface is deleted', async t => {
  const f = await computeFixture(t);
  const nic = await f.nic('api');
  const before = structuredClone([...f.store.resources]);
  const blocked = await f.call('DELETE', subnetId, undefined, apiVersion);
  assert.equal(blocked.status, 400);
  assert.equal(blocked.body.error.code, 'InUseSubnetCannotBeDeleted');
  assert.ok(blocked.body.error.message.toLowerCase().includes(nic.body.properties.ipConfigurations[0].id.toLowerCase()));
  assert.deepEqual([...f.store.resources], before);

  const replacement = await refused(f, 'virtualNetworks/vnet', { location: 'westus2', properties: {
    addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: [],
  } }, 400, blocked.body.error.code);
  assert.equal(replacement.error.message, blocked.body.error.message);
  assert.equal(replacement.deploymentStatus, 201);

  await f.ok('DELETE', nic.body.id, undefined, apiVersion);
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
