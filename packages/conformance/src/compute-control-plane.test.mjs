import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { capabilityById } from '../../core/src/azure-tier1-capabilities.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { computeFixture, group, linuxOsProfile, scaleSetBody, sub, subnetId, vmBody, windows } from './compute-fixture.mjs';

// These checks read the emulator's own diagnostics, which Azure bodies leave out by default.
process.env.GLOBALSTACK_ARM_DIAGNOSTICS = 'include';

const errorCode = result => result.body?.error?.code;

test('compute capability is registered as an extended capability with known gaps', () => {
  const capability = capabilityById('compute-virtual-machines');
  assert.equal(capability.tier, null);
  assert.ok(capability.resourceTypes.includes('Microsoft.Compute/virtualMachines'));
  assert.ok(capability.resourceTypes.includes('Microsoft.Network/networkInterfaces'));
  assert.ok(capability.knownGaps.some(gap => gap.includes('Windows VMs are records only')));
});

test('network interfaces allocate subnet addresses and validate references', async t => {
  const f = await computeFixture(t);
  const first = await f.nic('nic1');
  assert.equal(first.status, 201);
  assert.equal(first.body.properties.ipConfigurations[0].properties.privateIPAddress, '10.0.0.4');
  assert.equal((await f.nic('nic2')).body.properties.ipConfigurations[0].properties.privateIPAddress, '10.0.0.5');
  const fixed = await f.nic('nic3', { privateIPAllocationMethod: 'Static', privateIPAddress: '10.0.0.40' });
  assert.equal(fixed.body.properties.ipConfigurations[0].properties.privateIPAllocationMethod, 'Static');
  const subnet = await f.ok('GET', subnetId, undefined, '2023-09-01');
  assert.equal(subnet.body.properties.ipConfigurations.length, 3);

  const nicPath = name => `${group}/providers/Microsoft.Network/networkInterfaces/${name}`;
  const put = (name, properties) => f.call('PUT', nicPath(name), { location: 'westus2', properties: { ipConfigurations: [{ name: 'ip', properties }] } }, '2023-09-01');
  const missingSubnet = await put('bad', { subnet: { id: `${subnetId}x` } });
  assert.equal(missingSubnet.status, 400);
  assert.equal(errorCode(missingSubnet), 'InvalidResourceReference');
  assert.equal(errorCode(await put('bad', { subnet: { id: subnetId }, privateIPAllocationMethod: 'Static', privateIPAddress: '10.0.0.40' })), 'PrivateIPAddressIsAllocated');
  assert.equal(errorCode(await put('bad', { subnet: { id: subnetId }, privateIPAllocationMethod: 'Static', privateIPAddress: '10.1.0.9' })), 'PrivateIPAddressNotInSubnet');
  assert.equal(errorCode(await f.call('PUT', nicPath('bad'), { location: 'westus2', properties: {} }, '2023-09-01')), 'InvalidRequestFormat');

  await f.ok('DELETE', nicPath('nic3'), undefined, '2023-09-01');
  assert.equal((await f.ok('GET', subnetId, undefined, '2023-09-01')).body.properties.ipConfigurations.length, 2);
  assert.equal((await f.ok('GET', `${group}/providers/Microsoft.Network/networkInterfaces`, undefined, '2023-09-01')).body.value.length, 2);
});

test('a Linux VM is created with an implicit OS disk, attached NIC and a provisioning transition', async t => {
  const f = await computeFixture(t);
  await f.nic('nic1');
  const created = await f.call('PUT', f.vm('vm1'), vmBody({ extra: { userData: 'aGVsbG8=', additionalCapabilities: {} } }));
  assert.equal(created.status, 201);
  assert.ok(created.headers.get('azure-asyncoperation'));
  assert.equal(created.body.properties.provisioningState, 'Creating');
  assert.equal(created.body.properties.osProfile.adminPassword, undefined);
  assert.equal(created.body.properties.userData, undefined);
  assert.equal(created.body.properties.storageProfile.osDisk.osType, 'Linux');
  assert.match(created.body.properties.vmId, /^[0-9a-f-]{36}$/);
  assert.equal(created.body.properties.osProfile.computerName, 'vm1');
  assert.equal((await f.call('GET', created.headers.get('azure-asyncoperation'))).body.status, 'Succeeded');
  const read = await f.ok('GET', `${f.vm('vm1')}?$expand=userData`);
  assert.equal(read.body.properties.provisioningState, 'Succeeded');
  assert.ok(!('additionalCapabilities' in read.body.properties));
  assert.equal(read.body.properties.userData, 'aGVsbG8=');

  const osDisk = await f.ok('GET', read.body.properties.storageProfile.osDisk.managedDisk.id);
  assert.equal(osDisk.body.managedBy, read.body.id);
  assert.equal(osDisk.body.properties.diskState, 'Attached');
  assert.equal(osDisk.body.properties.creationData.createOption, 'FromImage');
  const nic = await f.ok('GET', `${group}/providers/Microsoft.Network/networkInterfaces/nic1`, undefined, '2023-09-01');
  assert.equal(nic.body.properties.virtualMachine.id, read.body.id);
  assert.match(nic.body.properties.macAddress, /^00-0D-3A(-[0-9A-F]{2}){3}$/);

  const view = await f.ok('GET', `${f.vm('vm1')}/instanceView`);
  assert.deepEqual(view.body.statuses.map(status => status.code), ['ProvisioningState/succeeded', 'PowerState/running']);
  assert.equal(view.body.globalstack.runtime.mode, 'metadata-only');
  const list = await f.ok('GET', `${group}/providers/Microsoft.Compute/virtualMachines`);
  assert.deepEqual(list.body.value.map(vm => vm.name), ['vm1']);

  const inUse = await f.call('DELETE', `${group}/providers/Microsoft.Network/networkInterfaces/nic1`, undefined, '2023-09-01');
  assert.equal(inUse.status, 400);
  assert.equal(errorCode(inUse), 'NicInUse');
  const run = await f.call('POST', `${f.vm('vm1')}/runCommand`, { commandId: 'RunShellScript', script: ['echo hi'] });
  assert.equal(run.status, 501);
  assert.match(run.body.error.message, /Docker workloads are disabled/);
});

test('VM validation rejects the common Azure mistakes', async t => {
  const f = await computeFixture(t);
  await f.nic('nic1');
  await f.nic('nic2');
  const attempt = body => f.call('PUT', f.vm('bad'), body);
  const expectError = async (body, code, target, pattern) => {
    const result = await attempt(body);
    assert.ok(result.status >= 400, JSON.stringify(result.body));
    assert.equal(errorCode(result), code);
    if (target) assert.equal(result.body.error.target, target);
    if (pattern) assert.match(result.body.error.message, pattern);
  };
  await expectError({ ...vmBody(), properties: { ...vmBody().properties, networkProfile: undefined } }, 'InvalidParameter', 'networkProfile', /Required parameter 'networkProfile' is missing/);
  const missingNic = vmBody({ nic: 'absent' });
  const missing = await attempt(missingNic);
  assert.equal(missing.status, 404);
  assert.equal(errorCode(missing), 'NotFound');
  await expectError(vmBody({ size: 'Standard_Imaginary9' }), 'InvalidParameter', 'vmSize', /provided for the VM size is not valid/);
  await expectError(vmBody({ osProfile: { ...linuxOsProfile(), adminUsername: 'admin' } }), 'InvalidParameter', 'adminUsername', /not allowed/);
  const wrongPath = linuxOsProfile();
  wrongPath.linuxConfiguration.ssh.publicKeys[0].path = '/root/.ssh/authorized_keys';
  await expectError(vmBody({ osProfile: wrongPath }), 'InvalidParameter', 'linuxConfiguration.ssh.publicKeys.path', /\/home\/azureuser\/\.ssh\/authorized_keys/);
  const noAuth = linuxOsProfile();
  noAuth.linuxConfiguration.ssh.publicKeys = [];
  await expectError(vmBody({ osProfile: noAuth }), 'InvalidParameter', 'linuxConfiguration', /must be enabled in Linux profile/);
  await expectError(vmBody({ osProfile: { ...linuxOsProfile(), customData: 'not base64!' } }), 'InvalidParameter', 'customData');
  await expectError(vmBody({ image: windows, osProfile: { adminUsername: 'azureadmin', windowsConfiguration: {} } }), 'InvalidParameter', 'adminPassword', /missing/);
  await expectError(vmBody({ image: windows, osProfile: { adminUsername: 'azureadmin', adminPassword: 'password', windowsConfiguration: {} } }),
    'InvalidParameter', 'adminPassword', /between 8-123 characters long and must satisfy at least 3/);
  const longName = await f.call('PUT', f.vm('windows-name-too-long'), vmBody({ image: windows, osProfile: { adminUsername: 'azureadmin', adminPassword: 'Str0ng!Password' } }));
  assert.equal(longName.body.error.target, 'computerName');
  assert.match(longName.body.error.message, /cannot be more than 15 characters/);
  const twoNics = vmBody();
  twoNics.properties.networkProfile.networkInterfaces.push({ id: `${group}/providers/Microsoft.Network/networkInterfaces/nic2` });
  await expectError(twoNics, 'InvalidParameter', 'networkProfile.networkInterfaces', /primary/);
  await expectError(vmBody({ dataDisks: [{ lun: 0, createOption: 'Empty', diskSizeGB: 4 }, { lun: 0, createOption: 'Empty', diskSizeGB: 4 }] }), 'InvalidParameter', 'dataDisks', /LUN 0 already exists/);
  await expectError(vmBody({ size: 'Standard_B1s', dataDisks: [0, 1, 2].map(lun => ({ lun, createOption: 'Empty', diskSizeGB: 4 })) }), 'OperationNotAllowed', 'dataDisks', /maximum number of data disks/);
  assert.equal((await f.call('GET', f.vm('bad'))).status, 404, 'a rejected VM is not stored');

  await f.ok('PUT', f.vm('vm1'), vmBody({ osProfile: linuxOsProfile({ customData: Buffer.from('#!/bin/sh\necho hi\n').toString('base64') }) }));
  const taken = await attempt(vmBody());
  assert.equal(errorCode(taken), 'NicInUse');
  const rename = await f.call('PUT', f.vm('vm1'), { properties: { osProfile: { adminUsername: 'someoneelse' } } });
  assert.equal(errorCode(rename), 'PropertyChangeNotAllowed');
  const newData = await f.call('PATCH', f.vm('vm1'), { properties: { osProfile: { customData: Buffer.from('other').toString('base64') } } });
  assert.equal(errorCode(newData), 'PropertyChangeNotAllowed');
  assert.equal(newData.body.error.target, 'customData');
});

test('a Windows VM is a record whose power state follows actions', async t => {
  const f = await computeFixture(t);
  await f.nic('winnic');
  const created = await f.ok('PUT', f.vm('win1'), vmBody({ nic: 'winnic', image: windows,
    osProfile: { adminUsername: 'azureadmin', adminPassword: 'Str0ng!Passw0rd', windowsConfiguration: { enableAutomaticUpdates: true } } }));
  assert.equal(created.body.properties.storageProfile.osDisk.osType, 'Windows');
  assert.equal(created.body.properties.storageProfile.osDisk.diskSizeGB, 127);
  assert.ok(created.body.properties.osProfile.windowsConfiguration);
  const power = async () => (await f.ok('GET', `${f.vm('win1')}/instanceView`)).body.statuses.find(status => status.code.startsWith('PowerState/')).code;
  assert.equal((await f.settle(await f.call('POST', `${f.vm('win1')}/powerOff`))).status.status, 'Succeeded');
  assert.equal(await power(), 'PowerState/stopped');
  const restart = await f.call('POST', `${f.vm('win1')}/restart`);
  assert.equal(restart.status, 409);
  assert.equal(errorCode(restart), 'OperationNotAllowed');
  await f.settle(await f.call('POST', `${f.vm('win1')}/deallocate`));
  assert.equal(await power(), 'PowerState/deallocated');
  const osDisk = (await f.ok('GET', f.vm('win1'))).body.properties.storageProfile.osDisk.managedDisk.id;
  assert.equal((await f.ok('GET', osDisk)).body.properties.diskState, 'Reserved');
  assert.equal((await f.call('POST', `${f.vm('win1')}/runCommand`, { commandId: 'RunPowerShellScript', script: ['dir'] })).status, 409);
  await f.settle(await f.call('POST', `${f.vm('win1')}/start`));
  assert.equal(await power(), 'PowerState/running');
  assert.equal((await f.ok('GET', osDisk)).body.properties.diskState, 'Attached');
  await f.settle(await f.call('POST', `${f.vm('win1')}/restart`));
  assert.equal(await power(), 'PowerState/running');
  const run = await f.call('POST', `${f.vm('win1')}/runCommand`, { commandId: 'RunPowerShellScript', script: ['dir'] });
  assert.equal(run.status, 501);
  const extension = await f.ok('PUT', `${f.vm('win1')}/extensions/setup`, { location: 'westus2', properties: {
    publisher: 'Microsoft.Compute', type: 'CustomScriptExtension', typeHandlerVersion: '1.10', settings: { commandToExecute: 'whoami' } } });
  assert.equal(extension.body.properties.provisioningState, 'Succeeded');
  const view = await f.ok('GET', `${f.vm('win1')}/extensions/setup?$expand=instanceView`);
  assert.match(view.body.properties.instanceView.statuses[0].message, /without running it/);
});

test('managed disks attach and detach through the VM model', async t => {
  const f = await computeFixture(t);
  await f.nic('nic1');
  await f.nic('nic2');
  const empty = await f.call('PUT', f.disk('data1'), { location: 'westus2', sku: { name: 'Premium_LRS' }, properties: { creationData: { createOption: 'Empty' }, diskSizeGB: 64 } });
  assert.equal(empty.status, 200);
  assert.equal(empty.body.properties.diskState, 'Unattached');
  assert.equal(empty.body.properties.tier, 'P6');
  assert.equal(empty.body.sku.tier, 'Premium');
  assert.equal(errorCode(await f.call('PUT', f.disk('nosize'), { location: 'westus2', properties: { creationData: { createOption: 'Empty' } } })), 'InvalidParameter');
  assert.equal((await f.call('GET', f.disk('nosize'))).status, 404);
  assert.equal((await f.call('PUT', f.disk('copy'), { location: 'westus2', properties: { creationData: { createOption: 'Copy', sourceResourceId: f.disk('data1') }, diskSizeGB: 4 } })).status, 501);

  await f.ok('PUT', f.vm('vm1'), vmBody({ dataDisks: [{ lun: 0, createOption: 'Attach', managedDisk: { id: f.disk('data1') } },
    { lun: 1, createOption: 'Empty', diskSizeGB: 8, deleteOption: 'Delete' }] }));
  const vm = (await f.ok('GET', f.vm('vm1'))).body;
  assert.deepEqual(vm.properties.storageProfile.dataDisks.map(disk => [disk.lun, disk.createOption, disk.diskSizeGB]), [[0, 'Attach', 64], [1, 'Empty', 8]]);
  const implicit = vm.properties.storageProfile.dataDisks[1].managedDisk.id;
  assert.equal((await f.ok('GET', f.disk('data1'))).body.managedBy, vm.id);
  assert.equal((await f.ok('GET', implicit)).body.properties.diskState, 'Attached');

  const busy = await f.call('DELETE', f.disk('data1'));
  assert.equal(busy.status, 409);
  assert.equal(errorCode(busy), 'OperationNotAllowed');
  const second = await f.call('PUT', f.vm('vm2'), vmBody({ nic: 'nic2', dataDisks: [{ lun: 0, createOption: 'Attach', managedDisk: { id: f.disk('data1') } }] }));
  assert.equal(second.status, 409);
  assert.match(second.body.error.message, /already attached/);

  const detach = await f.ok('PATCH', f.vm('vm1'), { properties: { storageProfile: { dataDisks: vm.properties.storageProfile.dataDisks.map(disk => disk.lun === 0 ? { ...disk, toBeDetached: true } : disk) } } });
  assert.deepEqual(detach.body.properties.storageProfile.dataDisks.map(disk => disk.lun), [1]);
  assert.equal(detach.body.properties.storageProfile.osDisk.osType, 'Linux', 'PATCH keeps the rest of the storage profile');
  const freed = await f.ok('GET', f.disk('data1'));
  assert.equal(freed.body.managedBy, undefined);
  assert.equal(freed.body.properties.diskState, 'Unattached');
  await f.ok('PUT', f.vm('vm2'), vmBody({ nic: 'nic2', dataDisks: [{ lun: 3, createOption: 'Attach', managedDisk: { id: f.disk('data1') } }] }));
  assert.match((await f.ok('GET', f.disk('data1'))).body.managedBy, /vm2$/);

  const resized = await f.call('PUT', f.disk('data1'), { location: 'westus2', properties: { creationData: { createOption: 'Empty' }, diskSizeGB: 32 } });
  assert.equal(resized.status, 400);

  const removal = await f.call('DELETE', f.vm('vm1'));
  assert.equal(removal.status, 202);
  await f.settle(removal);
  assert.equal((await f.call('GET', implicit)).status, 404, 'deleteOption Delete removes the data disk');
  const osDisk = (await f.ok('GET', `${group}/providers/Microsoft.Compute/disks`)).body.value.find(disk => disk.name.startsWith('vm1_OsDisk'));
  assert.equal(osDisk.properties.diskState, 'Unattached', 'the default OS disk deleteOption detaches it');
  assert.equal((await f.ok('GET', `${group}/providers/Microsoft.Network/networkInterfaces/nic1`, undefined, '2023-09-01')).body.properties.virtualMachine, undefined);
  assert.equal((await f.call('DELETE', f.vm('vm1'))).status, 204);
});

test('scale sets scale out and in, list instances and run instance actions', async t => {
  const f = await computeFixture(t);
  const body = scaleSetBody({ capacity: 3 });
  body.properties.additionalCapabilities = {};
  body.properties.virtualMachineProfile.additionalCapabilities = {};
  const created = await f.call('PUT', f.vmss('web'), body);
  const read = (await f.ok('GET', f.vmss('web'))).body.properties;
  assert.ok(!('additionalCapabilities' in read));
  assert.ok(!('additionalCapabilities' in read.virtualMachineProfile));
  const upgrade = await f.call('GET', `${f.vmss('web')}/rollingUpgrades/latest`);
  assert.equal(upgrade.status, 404);
  assert.equal(errorCode(upgrade), 'ResourceNotFound');
  assert.equal(created.status, 201);
  assert.equal(created.body.sku.capacity, 3);
  assert.equal(created.body.properties.orchestrationMode, 'Uniform');
  assert.equal(created.body.properties.virtualMachineProfile.osProfile.computerNamePrefix, 'web');
  const instances = async () => (await f.ok('GET', `${f.vmss('web')}/virtualMachines`)).body.value;
  const first = await instances();
  assert.deepEqual(first.map(vm => vm.instanceId), ['0', '1', '2']);
  assert.deepEqual(first.map(vm => vm.name), ['web_0', 'web_1', 'web_2']);
  assert.deepEqual(first.map(vm => vm.properties.osProfile.computerName), ['web000000', 'web000001', 'web000002']);
  assert.ok(first.every(vm => vm.properties.latestModelApplied));

  await f.ok('PATCH', f.vmss('web'), { sku: { capacity: 5 } });
  assert.deepEqual((await instances()).map(vm => vm.instanceId), ['0', '1', '2', '3', '4']);
  await f.ok('PATCH', f.vmss('web'), { sku: { capacity: 2 } });
  assert.deepEqual((await instances()).map(vm => vm.instanceId), ['0', '1'], 'scale in removes the highest instance IDs');
  await f.ok('PATCH', f.vmss('web'), { sku: { capacity: 3 } });
  assert.deepEqual((await instances()).map(vm => vm.instanceId), ['0', '1', '5'], 'instance IDs are not reused');

  await f.settle(await f.call('POST', `${f.vmss('web')}/powerOff`, { instanceIds: ['1'] }));
  const view = await f.ok('GET', `${f.vmss('web')}/virtualMachines/1/instanceView`);
  assert.equal(view.body.statuses[1].code, 'PowerState/stopped');
  const summary = (await f.ok('GET', `${f.vmss('web')}/instanceView`)).body.virtualMachine.statusesSummary;
  assert.deepEqual(summary.find(item => item.code === 'PowerState/stopped'), { code: 'PowerState/stopped', count: 1 });
  const invalid = await f.call('POST', `${f.vmss('web')}/start`, { instanceIds: ['9'] });
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.error.message, /not an active Virtual Machine Scale Set VM instanceId/);

  await f.settle(await f.call('POST', `${f.vmss('web')}/delete`, { instanceIds: ['0'] }));
  assert.deepEqual((await instances()).map(vm => vm.instanceId), ['1', '5']);
  assert.equal((await f.ok('GET', f.vmss('web'))).body.sku.capacity, 2);
  await f.settle(await f.call('DELETE', `${f.vmss('web')}/virtualMachines/5`));
  assert.equal((await f.ok('GET', f.vmss('web'))).body.sku.capacity, 1);

  await f.ok('PATCH', f.vmss('web'), { properties: { virtualMachineProfile: { userData: 'Zm9v' } } });
  assert.equal((await instances())[0].properties.latestModelApplied, false, 'a manual upgrade policy leaves instances on the old model');

  const tooMany = await f.call('PATCH', f.vmss('web'), { sku: { capacity: 1001 } });
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.body.error.message, /sku.capacity' is out of range/);
  const flexible = await f.call('PUT', f.vmss('flex'), { ...scaleSetBody(), properties: { ...scaleSetBody().properties, orchestrationMode: 'Flexible' } });
  assert.equal(flexible.status, 501);
  const badSubnet = scaleSetBody();
  badSubnet.properties.virtualMachineProfile.networkProfile.networkInterfaceConfigurations[0].properties.ipConfigurations[0].properties.subnet.id = `${subnetId}x`;
  assert.equal(errorCode(await f.call('PUT', f.vmss('bad'), badSubnet)), 'InvalidResourceReference');

  await f.settle(await f.call('DELETE', f.vmss('web')));
  assert.equal((await f.call('GET', f.vmss('web'))).status, 404);
});

test('a scale set action whose body never arrives changes no instance', async t => {
  const f = await computeFixture(t);
  await f.ok('PUT', f.vmss('web'), scaleSetBody({ capacity: 3 }));
  // The body names one instance; the connection closes after its first bytes.
  const body = JSON.stringify({ instanceIds: ['0'] });
  const { port } = new URL(f.origin);
  const socket = connect(Number(port), '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  socket.write(`POST ${f.vmss('web')}/deallocate?api-version=2024-03-01 HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer globalstack-local-token\r\n`
    + `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, 5)}`);
  await new Promise(resolve => setTimeout(resolve, 100));
  socket.destroy();
  await new Promise(resolve => setTimeout(resolve, 200));
  const summary = (await f.ok('GET', `${f.vmss('web')}/instanceView`)).body.virtualMachine.statusesSummary;
  assert.deepEqual(summary.filter(item => item.code.startsWith('PowerState/')), [{ code: 'PowerState/running', count: 3 }]);
});

test('ARM template deployments create network interfaces and VMs through the compute plane', async t => {
  const f = await computeFixture(t);
  const template = {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [
      { type: 'Microsoft.Network/networkInterfaces', apiVersion: '2023-09-01', name: 'tnic', location: 'westus2',
        properties: { ipConfigurations: [{ name: 'ip', properties: { subnet: { id: subnetId } } }] } },
      { type: 'Microsoft.Compute/virtualMachines', apiVersion: '2024-03-01', name: 'tvm', location: 'westus2',
        dependsOn: ["[resourceId('Microsoft.Network/networkInterfaces', 'tnic')]"],
        properties: vmBody({ nic: 'tnic' }).properties },
    ],
  };
  const deployment = await f.call('PUT', `${group}/providers/Microsoft.Resources/deployments/compute`, { properties: { mode: 'Incremental', template } }, '2022-09-01');
  assert.ok(deployment.status < 300, JSON.stringify(deployment.body));
  const vm = await f.ok('GET', f.vm('tvm'));
  assert.equal(vm.body.properties.provisioningState, 'Succeeded');
  assert.match(vm.body.properties.storageProfile.osDisk.name, /^tvm_OsDisk_1_/);
  await f.ok('DELETE', group, undefined, '2021-04-01');
  assert.equal(f.store.resources.size, 0);
});

test('missing VM and scale set reads distinguish parent errors from missing resources', async t => {
  const f = await computeFixture(t);
  const vm = f.vm('absent'), set = f.vmss('absent');
  for (const version of ['2024-03-01', '2025-04-01']) {
    async function check(root, suffixes, code) {
      for (const suffix of suffixes) {
        const result = await f.call('GET', root + '/' + suffix, undefined, version);
        assert.equal(result.status, 404, suffix);
        assert.equal(errorCode(result), code, suffix);
      }
    }
    await check(vm, ['extensions', 'runCommands', 'EXTENSIONS'], 'ParentResourceNotFound');
    await check(vm, ['extensions/agent', 'runCommands/setup', 'instanceView'], 'ResourceNotFound');
    await check(set, ['extensions', 'extensions/agent', 'virtualMachines', 'virtualMachines/0',
      'virtualMachines/0/extensions', 'virtualMachines/0/extensions/agent', 'virtualMachines/0/instanceView'],
      'ParentResourceNotFound');
    await check(set, ['instanceView'], 'ResourceNotFound');
    assert.equal((await f.call('DELETE', set, undefined, version)).status, 204);
  }
});

test('missing VM and scale set parent errors stay scoped to observed GET versions', async t => {
  const f = await computeFixture(t);
  const vm = f.vm('absent'), set = f.vmss('absent');
  const olderVm = await f.call('GET', vm + '/extensions', undefined, '2023-09-01');
  assert.equal(olderVm.status, 404);
  assert.equal(errorCode(olderVm), 'ResourceNotFound');
  const olderSet = await f.call('GET', set + '/virtualMachines', undefined, '2023-09-01');
  assert.equal(olderSet.status, 404);
  assert.equal(errorCode(olderSet), 'ResourceNotFound');
});

test('a failure inside a resource plane returns 500 and leaves the server running', async t => {
  const store = new ResourceStore();
  store.putResourceGroup(sub, 'compute-tests', { location: 'westus2' });
  const compute = { owns: type => type.toLowerCase() === 'microsoft.compute/disks', put() {}, forget() {}, handleSubscriptionRoute: () => false,
    handle: async () => { throw new Error('plane failure'); } };
  const server = createArmServer({ store, compute });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const get = (path, apiVersion) => fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=${apiVersion}`,
    { headers: { authorization: 'Bearer globalstack-local-token' }, signal: AbortSignal.timeout(2000) });
  const failed = await get(`${group}/providers/Microsoft.Compute/disks/d1`, '2024-03-02');
  assert.equal(failed.status, 500);
  const body = await failed.json();
  assert.equal(body.error.code, 'GlobalStackInternalError');
  assert.ok(body.error.message);
  assert.equal((await get(group, '2022-09-01')).status, 200);
});

test('a network interface, a virtual machine and a scale set refuse an unknown region and keep a stored one', async t => {
  const f = await computeFixture(t);
  await f.nic('nic1');
  const nicBody = { location: 'westus2', properties: { ipConfigurations: [{ name: 'ipconfig1', properties: { subnet: { id: subnetId } } }] } };
  for (const [id, body, version] of [[`${group}/providers/Microsoft.Network/networkInterfaces/nic2`, nicBody, '2023-09-01'], [f.vm('vm1'), vmBody()], [f.vmss('set1'), scaleSetBody({ capacity: 0 })]]) {
    const [, type, name] = /providers\/(.+)\/([^/]+)$/.exec(id), apiVersion = version ?? '2024-03-01';
    const validate = location => f.call('POST', `${group}/providers/Microsoft.Resources/deployments/d/validate`, { properties: { mode: 'Incremental', template: {
      $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [{ type, apiVersion, name, ...body, location }] } } }, '2025-04-01');
    for (const location of ['zz_x', 'nowhere']) {
      assert.equal((await f.call('PUT', id, { ...body, location }, apiVersion)).status, 400, `${type} ${location}`);
      assert.equal((await validate(location)).status, 400, `${type} ${location}`);
    }
    const good = await validate('West US 2');
    assert.equal(good.status, 200, `${type} ${JSON.stringify(good.body)}`);
    await f.ok('PUT', id, body, apiVersion);
    f.store.resources.get(id.toLowerCase()).location = 'old_1';
    await f.ok('PUT', id, { ...body, location: 'old_1' }, apiVersion);
  }
});
