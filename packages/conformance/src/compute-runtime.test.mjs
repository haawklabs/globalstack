import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cloudInitScript, createComputeRuntime } from '../../azure-data-plane/src/compute-runtime.mjs';
import { workloadOwnerArgs } from '../../azure-data-plane/src/workload-owner.mjs';
import { computeFixture, fakeDocker, group, linuxOsProfile, scaleSetBody, vmBody, windows } from './compute-fixture.mjs';

// These checks read the emulator's own diagnostics, which Azure bodies leave out by default.
process.env.GLOBALSTACK_ARM_DIAGNOSTICS = 'include';

const b64 = text => Buffer.from(text).toString('base64');
const flagValues = (args, flag) => args.flatMap((value, index) => value === flag ? [args[index + 1]] : []);
const decodedHeredocs = script => [...script.matchAll(/<<'GLOBALSTACK_EOF'\n([\s\S]*?)GLOBALSTACK_EOF/g)].map(match => Buffer.from(match[1].replace(/\n/g, ''), 'base64').toString('utf8'));

async function runtimeFixture(t, docker = fakeDocker()) {
  const runtime = createComputeRuntime({ exec: docker.exec, dockerWorkloads: true, imdsEndpoint: 'http://host.docker.internal:10012' });
  const f = await computeFixture(t, { runtime });
  t.after(() => runtime.dispose());
  return { ...f, runtime, docker };
}

test('cloud-init subset translates shell scripts and cloud-config, and names what it skips', () => {
  const shell = cloudInitScript(b64('#!/bin/bash\necho from-shell\n'));
  assert.deepEqual(shell.skipped, []);
  assert.ok(decodedHeredocs(shell.script).includes('#!/bin/bash\necho from-shell\n'));
  const config = cloudInitScript(b64(['#cloud-config', 'package_update: true', 'packages: [nginx, [curl, 7.81.0-1]]',
    'write_files:', '  - path: /etc/app.conf', '    content: aGVsbG8=', '    encoding: b64', "    permissions: '0600'",
    'runcmd:', '  - echo one', '  - [touch, /tmp/two]', 'users: [default]', ''].join('\n')));
  assert.deepEqual(config.skipped, ['users']);
  assert.match(config.script, /apt-get update/);
  assert.match(config.script, /apt-get install -y 'nginx' 'curl=7\.81\.0-1'/);
  assert.match(config.script, /chmod '0600' '\/etc\/app\.conf'/);
  const bodies = decodedHeredocs(config.script);
  assert.ok(bodies.includes('hello'));
  assert.ok(bodies.includes("#!/bin/sh\necho one\n'touch' '/tmp/two'\n"));
  assert.ok(config.script.indexOf('/etc/app.conf') < config.script.indexOf('apt-get'), 'write_files runs before packages and runcmd');
  assert.deepEqual(cloudInitScript(b64('#include\nhttps://example.test/x')).skipped, ['#include']);
  assert.deepEqual(cloudInitScript(b64('Content-Type: multipart/mixed; boundary="x"\n')).skipped, ['mime-multipart']);
});

test('a Linux Ubuntu VM runs as a labelled container that boots its customData once and follows power actions', async t => {
  const docker = fakeDocker({ onExec: (args, script) => script?.includes('echo hello')
    ? { stdout: 'hello\n', stderr: 'warn\n' } : { stdout: '', stderr: '' } });
  const f = await runtimeFixture(t, docker);
  await f.nic('nic1');
  const customData = b64('#cloud-config\nruncmd:\n  - echo booted > /tmp/booted\n');
  await f.ok('PUT', f.vm('vm1'), vmBody({ osProfile: linuxOsProfile({ customData }), dataDisks: [{ lun: 0, createOption: 'Empty', diskSizeGB: 8 }] }));
  await f.compute.settle();
  const vmId = `${group}/providers/Microsoft.Compute/virtualMachines/vm1`;

  const [network] = docker.verbs('network');
  assert.deepEqual(network.args.slice(0, 2), ['network', 'create']);
  assert.ok(network.args.includes('globalstack.managed=compute-vm') && network.args.includes(workloadOwnerArgs()[1]));
  const [volume] = docker.verbs('volume');
  assert.ok(volume.args.includes('globalstack.managed=compute-disk') && volume.args.includes(workloadOwnerArgs()[1]));
  const [run] = docker.verbs('run');
  assert.deepEqual(run.args.slice(-3), ['ubuntu:22.04@sha256:b000e69a50ff940390233025e7a337fb8469b509e2334fa4d018ac30f3e18cdb', 'sleep', 'infinity']);
  assert.ok(flagValues(run.args, '--label').includes(`globalstack.resource-id=${vmId.toLowerCase()}`));
  for (const { args } of [volume, run]) {
    const owners = flagValues(args, '--label').filter(label => label.startsWith('globalstack.owner='));
    assert.deepEqual(owners, [workloadOwnerArgs()[1]]);
  }
  assert.equal(flagValues(run.args, '--hostname')[0], 'vm1');
  assert.equal(flagValues(run.args, '--memory')[0], '4096m');
  assert.ok(flagValues(run.args, '-e').includes('AZURE_POD_IDENTITY_AUTHORITY_HOST=http://host.docker.internal:10012'));
  assert.ok(flagValues(run.args, '-e').includes('GLOBALSTACK_IMDS_ENDPOINT=http://host.docker.internal:10012'));
  assert.ok(flagValues(run.args, '--add-host').includes('host.docker.internal:host-gateway'));
  assert.match(flagValues(run.args, '-v')[0], /^gs-disk-[0-9a-f]{24}:\/datadisks\/lun0$/);
  assert.ok(!run.args.includes('--privileged'));

  const boots = [...docker.scripts.values()].filter(script => script.includes('cloud-init-output.log'));
  assert.equal(boots.length, 1);
  assert.match(boots[0], /useradd -m -s \/bin\/bash 'azureuser'/);
  const bodies = decodedHeredocs(boots[0]);
  assert.ok(bodies.some(body => body.includes('ssh-ed25519')));
  assert.ok(bodies.includes('#!/bin/sh\necho booted > /tmp/booted\n'));
  assert.equal(f.runtime.callerFor('::ffff:172.30.0.2'), vmId);

  const view = async () => (await f.ok('GET', `${f.vm('vm1')}/instanceView`)).body;
  assert.deepEqual((await view()).globalstack.runtime, { mode: 'container', state: 'running', ipAddress: '172.30.0.2' });

  const invoked = await f.call('POST', `${f.vm('vm1')}/runCommand`, { commandId: 'RunShellScript', script: ['echo hello $GREETING'],
    parameters: [{ name: 'GREETING', value: 'world' }] });
  assert.equal(invoked.status, 202);
  const result = await f.settle(invoked);
  assert.equal(result.status.status, 'Succeeded');
  assert.equal(result.output.value[0].code, 'ProvisioningState/succeeded');
  assert.equal(result.output.value[0].message, 'Enable succeeded: \n[stdout]\nhello\n\n[stderr]\nwarn\n\n');
  const exec = docker.calls.findLast(call => call.args[0] === 'exec' && call.args.includes('/bin/bash'));
  assert.ok(flagValues(exec.args, '-e').includes('GREETING'));
  assert.equal(exec.env.GREETING, 'world');
  const badCommand = await f.call('POST', `${f.vm('vm1')}/runCommand`, { commandId: 'RunPowerShellScript', script: ['dir'] });
  assert.equal(badCommand.status, 400);

  await f.settle(await f.call('POST', `${f.vm('vm1')}/powerOff`));
  assert.deepEqual(docker.verbs('stop').map(call => call.args.at(-1)), [run.args[run.args.indexOf('--name') + 1]]);
  assert.equal((await view()).globalstack.runtime.state, 'stopped');
  assert.equal(f.runtime.callerFor('172.30.0.2'), null);
  const blocked = await f.call('POST', `${f.vm('vm1')}/runCommand`, { commandId: 'RunShellScript', script: ['true'] });
  assert.equal(blocked.status, 409);
  await f.settle(await f.call('POST', `${f.vm('vm1')}/start`));
  assert.equal(docker.verbs('start').length, 1);
  await f.settle(await f.call('POST', `${f.vm('vm1')}/restart`));
  assert.equal(docker.verbs('restart').length, 1);
  await f.settle(await f.call('POST', `${f.vm('vm1')}/deallocate`));
  assert.equal(docker.verbs('stop').length, 2);
  assert.equal((await view()).statuses[1].code, 'PowerState/deallocated');
  await f.settle(await f.call('POST', `${f.vm('vm1')}/start`));
  assert.equal([...docker.scripts.values()].filter(script => script.includes('cloud-init-output.log')).length, 1, 'customData runs only at first boot');

  const current = (await f.ok('GET', f.vm('vm1'))).body;
  await f.ok('PATCH', f.vm('vm1'), { properties: { storageProfile: { dataDisks: [...current.properties.storageProfile.dataDisks, { lun: 1, createOption: 'Empty', diskSizeGB: 4 }] } } });
  await f.compute.settle();
  const [commit] = docker.verbs('commit');
  assert.ok(commit, 'attaching a disk to a running VM recreates the container from a snapshot');
  const snapshot = commit.args.at(-1);
  const rerun = docker.verbs('run').at(-1);
  assert.equal(rerun.args.at(-3), snapshot);
  assert.equal(flagValues(rerun.args, '-v').length, 2);

  await f.settle(await f.call('DELETE', f.vm('vm1')));
  assert.ok(docker.verbs('rm').some(call => call.args.includes('-f')));
  assert.ok(docker.verbs('rmi').some(call => call.args.includes(snapshot)));
  assert.ok(docker.calls.some(call => call.args[0] === 'network' && call.args[1] === 'rm'));
  assert.equal(f.runtime.status(vmId).state, 'unmanaged');
  const disks = (await f.ok('GET', `${group}/providers/Microsoft.Compute/disks`)).body.value.filter(disk => !disk.name.includes('OsDisk'));
  assert.equal(disks.length, 2, 'detached data disks remain');
  await f.settle(await f.call('DELETE', disks[0].id));
  await f.compute.settle();
  assert.ok(docker.calls.some(call => call.args[0] === 'volume' && call.args[1] === 'rm'));
});

test('the CustomScript extension runs inside the VM and reports failures', async t => {
  const docker = fakeDocker({ onExec: (args, script) => {
    if (script?.includes('exit 3')) throw Object.assign(new Error('failed'), { code: 3, stdout: 'partial\n', stderr: 'boom\n' });
    return { stdout: script?.includes('echo cse') ? 'cse\n' : '', stderr: '' };
  } });
  const f = await runtimeFixture(t, docker);
  await f.nic('nic1');
  await f.ok('PUT', f.vm('vm1'), vmBody());
  await f.compute.settle();
  const extension = settings => ({ location: 'westus2', properties: { publisher: 'Microsoft.Azure.Extensions', type: 'CustomScript', typeHandlerVersion: '2.1', ...settings } });
  const created = await f.call('PUT', `${f.vm('vm1')}/extensions/setup`, extension({ settings: {}, protectedSettings: { commandToExecute: 'echo cse' } }));
  assert.equal(created.status, 201);
  assert.equal(created.body.properties.provisioningState, 'Creating');
  assert.equal(created.body.properties.protectedSettings, undefined);
  assert.equal((await f.settle(created)).status.status, 'Succeeded');
  const read = await f.ok('GET', `${f.vm('vm1')}/extensions/setup?$expand=instanceView`);
  assert.equal(read.body.properties.provisioningState, 'Succeeded');
  assert.equal(read.body.properties.protectedSettings, undefined);
  assert.match(read.body.properties.instanceView.statuses[0].message, /Enable succeeded: \n\[stdout\]\ncse/);
  const script = [...docker.scripts.values()].find(body => body.includes('echo cse'));
  assert.match(script, /^cd \/var\/lib\/waagent\/custom-script\/download\/0\n/);

  const inline = await f.call('PUT', `${f.vm('vm1')}/extensions/inline`, extension({ settings: { script: b64('echo cse\n') } }));
  assert.equal((await f.settle(inline)).status.status, 'Succeeded');
  const failing = await f.call('PUT', `${f.vm('vm1')}/extensions/broken`, extension({ settings: { commandToExecute: 'exit 3' } }));
  const failed = await f.settle(failing);
  assert.equal(failed.status.status, 'Failed');
  assert.equal(failed.status.error.code, 'VMExtensionProvisioningError');
  const broken = await f.ok('GET', `${f.vm('vm1')}/extensions/broken?$expand=instanceView`);
  assert.equal(broken.body.properties.provisioningState, 'Failed');
  assert.match(broken.body.properties.instanceView.statuses[0].message, /exit status=3\n\[stdout\]\npartial/);
  const vmView = (await f.ok('GET', `${f.vm('vm1')}/instanceView`)).body;
  assert.deepEqual(vmView.extensions.map(item => item.name).sort(), ['broken', 'inline', 'setup']);
  const empty = await f.call('PUT', `${f.vm('vm1')}/extensions/empty`, extension({ settings: {} }));
  assert.equal(empty.status, 400);
  await f.settle(await f.call('POST', `${f.vm('vm1')}/deallocate`));
  assert.equal((await f.call('PUT', `${f.vm('vm1')}/extensions/late`, extension({ settings: { commandToExecute: 'true' } }))).status, 409);
});

test('Windows VMs, unmapped Linux images and disabled Docker workloads never start containers', async t => {
  const docker = fakeDocker();
  const f = await runtimeFixture(t, docker);
  await f.nic('nic1');
  await f.nic('nic2');
  await f.ok('PUT', f.vm('win1'), vmBody({ image: windows, osProfile: { adminUsername: 'azureadmin', adminPassword: 'Str0ng!Passw0rd', windowsConfiguration: {} } }));
  await f.ok('PUT', f.vm('deb1'), vmBody({ nic: 'nic2', image: { publisher: 'Debian', offer: 'debian-12', sku: '12-gen2', version: 'latest' } }));
  await f.settle(await f.call('POST', `${f.vm('win1')}/powerOff`));
  await f.compute.settle();
  assert.equal(docker.calls.length, 0);
  const view = (await f.ok('GET', `${f.vm('deb1')}/instanceView`)).body;
  assert.equal(view.globalstack.runtime.mode, 'metadata-only');
  assert.match(view.globalstack.runtime.reason, /Ubuntu 22\.04 or 24\.04/);
  const run = await f.call('POST', `${f.vm('deb1')}/runCommand`, { commandId: 'RunShellScript', script: ['true'] });
  assert.equal(run.status, 501);

  const disabled = createComputeRuntime({ exec: docker.exec, dockerWorkloads: false });
  await assert.rejects(disabled.ensure('/x', { image: 'ubuntu-22.04', dataDisks: [] }, 'running'), { code: 'DockerWorkloadsDisabled' });
  assert.equal(docker.calls.length, 0);
});

test('a failed container start is reported and its partial resources are removed', async t => {
  const docker = fakeDocker({ fail: args => args[0] === 'run' ? Object.assign(new Error('image pull failed'), { stderr: 'pull access denied' }) : null });
  const f = await runtimeFixture(t, docker);
  await f.nic('nic1');
  await f.ok('PUT', f.vm('vm1'), vmBody());
  await f.compute.settle();
  const runtime = (await f.ok('GET', `${f.vm('vm1')}/instanceView`)).body.globalstack.runtime;
  assert.equal(runtime.state, 'failed');
  assert.match(runtime.error, /image pull failed/);
  assert.ok(docker.calls.some(call => call.args[0] === 'network' && call.args[1] === 'rm'), 'the network created for the VM is removed');
});

test('a scale set runs one container per instance and runs its CustomScript extension on each', async t => {
  const docker = fakeDocker({ onExec: (args, script) => ({ stdout: script?.includes('hostname') ? 'web000000\n' : '', stderr: '' }) });
  const f = await runtimeFixture(t, docker);
  await f.ok('PUT', f.vmss('web'), scaleSetBody({ capacity: 2, customData: b64('#!/bin/sh\necho scale\n'), extensions: [{ name: 'init',
    properties: { publisher: 'Microsoft.Azure.Extensions', type: 'CustomScript', typeHandlerVersion: '2.1', protectedSettings: { commandToExecute: 'echo ext' } } }] }));
  await f.compute.settle();
  const runs = docker.verbs('run');
  assert.equal(runs.length, 2);
  assert.deepEqual(runs.map(call => flagValues(call.args, '--hostname')[0]), ['web000000', 'web000001']);
  assert.equal([...docker.scripts.values()].filter(script => script.includes('echo ext')).length, 2);
  const instance = (await f.ok('GET', `${f.vmss('web')}/virtualMachines/0?$expand=instanceView`)).body;
  assert.equal(instance.properties.instanceView.extensions[0].statuses[0].code, 'ProvisioningState/succeeded');
  assert.equal(instance.properties.instanceView.globalstack.runtime.state, 'running');
  assert.equal(f.runtime.callerFor('172.30.0.3'), `${f.vmss('web')}/virtualMachines/1`);

  const result = await f.settle(await f.call('POST', `${f.vmss('web')}/virtualMachines/0/runCommand`, { commandId: 'RunShellScript', script: ['hostname'] }));
  assert.match(result.output.value[0].message, /\[stdout\]\nweb000000/);

  await f.settle(await f.call('POST', `${f.vmss('web')}/deallocate`, { instanceIds: ['1'] }));
  assert.equal(docker.verbs('stop').length, 1);
  await f.ok('PATCH', f.vmss('web'), { sku: { capacity: 1 } });
  await f.compute.settle();
  assert.equal(f.runtime.status(`${f.vmss('web')}/virtualMachines/1`).state, 'unmanaged');
  await f.ok('PATCH', f.vmss('web'), { sku: { capacity: 3 } });
  await f.compute.settle();
  assert.equal(docker.verbs('run').length, 4);
  await f.settle(await f.call('DELETE', f.vmss('web')));
  await f.compute.settle();
  assert.equal(docker.verbs('rm').length, 4);
});

test('CustomScript extension sanitizes dot-segment download filenames from fileUris', async t => {
  const { createServer } = await import('node:http');
  const httpServer = createServer((_req, res) => { res.writeHead(200); res.end('echo ok\n'); });
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => httpServer.close(resolve)));
  const docker = fakeDocker();
  const f = await runtimeFixture(t, docker);
  await f.nic('nic1');
  await f.ok('PUT', f.vm('vm1'), vmBody());
  await f.compute.settle();
  const base = `http://127.0.0.1:${httpServer.address().port}/scripts`;
  const created = await f.call('PUT', `${f.vm('vm1')}/extensions/setup`, {
    location: 'westus2',
    properties: {
      publisher: 'Microsoft.Azure.Extensions',
      type: 'CustomScript',
      typeHandlerVersion: '2.1',
      settings: { fileUris: [`${base}/%2e%2e`, `${base}/setup%20file.sh`], commandToExecute: 'echo done' },
    },
  });
  assert.equal((await f.settle(created)).status.status, 'Succeeded');
  const copied = docker.calls.filter(call => call.args[0] === 'cp').map(call => call.args[2]);
  assert.ok(copied.some(dest => dest.endsWith('/setup file.sh')));
  assert.ok(copied.some(dest => dest.endsWith('/download')), `expected sanitized download path, got ${JSON.stringify(copied)}`);
  assert.ok(!copied.some(dest => dest.endsWith('/..')), `dot-dot path must not be copied: ${JSON.stringify(copied)}`);
});
