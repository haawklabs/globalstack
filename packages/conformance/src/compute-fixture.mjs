import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createComputeControlPlane } from '../../azure-control-plane/src/compute-control-plane.mjs';

export const sub = '00000000-0000-0000-0000-000000000000';
export const group = `/subscriptions/${sub}/resourceGroups/compute-tests`;
export const subnetId = `${group}/providers/Microsoft.Network/virtualNetworks/vnet/subnets/default`;
export const sshKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGlvY2FsLXRlc3Qta2V5LW9ubHk local@test';
export const ubuntu = { publisher: 'Canonical', offer: '0001-com-ubuntu-server-jammy', sku: '22_04-lts-gen2', version: 'latest' };
export const windows = { publisher: 'MicrosoftWindowsServer', offer: 'WindowsServer', sku: '2022-datacenter-azure-edition', version: 'latest' };

export const linuxOsProfile = (extra = {}) => ({ adminUsername: 'azureuser', linuxConfiguration: { disablePasswordAuthentication: true,
  ssh: { publicKeys: [{ path: '/home/azureuser/.ssh/authorized_keys', keyData: sshKey }] } }, ...extra });

export function vmBody({ nic = 'nic1', image = ubuntu, osProfile = linuxOsProfile(), size = 'Standard_B2s', dataDisks, identity, extra = {} } = {}) {
  return { location: 'westus2', ...(identity ? { identity } : {}), properties: { hardwareProfile: { vmSize: size },
    storageProfile: { imageReference: image, ...(dataDisks ? { dataDisks } : {}) }, osProfile,
    networkProfile: { networkInterfaces: [{ id: `${group}/providers/Microsoft.Network/networkInterfaces/${nic}` }] }, ...extra } };
}

export function scaleSetBody({ capacity = 2, image = ubuntu, customData, extensions, identity } = {}) {
  return { location: 'westus2', ...(identity ? { identity } : {}), sku: { name: 'Standard_B1s', tier: 'Standard', capacity }, properties: {
    upgradePolicy: { mode: 'Manual' },
    virtualMachineProfile: {
      osProfile: { computerNamePrefix: 'web', ...linuxOsProfile(customData ? { customData } : {}) },
      storageProfile: { imageReference: image, osDisk: { createOption: 'FromImage' } },
      networkProfile: { networkInterfaceConfigurations: [{ name: 'nic', properties: { primary: true, ipConfigurations: [{ name: 'ip', properties: { subnet: { id: subnetId } } }] } }] },
      ...(extensions ? { extensionProfile: { extensions } } : {}),
    } } };
}

/** An ARM server on an ephemeral port with a resource group, a /24 subnet and a compute plane over the given runtime. */
export async function computeFixture(t, { runtime = null } = {}) {
  const store = new ResourceStore();
  const compute = createComputeControlPlane({ store, runtime });
  const server = createArmServer({ store, compute });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
  async function call(method, path, body, apiVersion = /\/disks(\/|$)/i.test(path) ? '2024-03-02' : '2024-03-01') {
    const url = path.startsWith('http') ? path : `${origin}${path}${path.includes('?') ? '&' : '?'}api-version=${apiVersion}`;
    const response = await fetch(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  }
  const ok = async (...args) => {
    const result = await call(...args);
    assert.ok(result.status < 300, `${args[0]} ${args[1]} -> ${result.status} ${JSON.stringify(result.body)}`);
    return result;
  };
  // Follows an Azure-AsyncOperation header until it leaves InProgress, then reads the monitor (Location) result.
  async function settle(result) {
    let status;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      status = await call('GET', result.headers.get('azure-asyncoperation'));
      if (status.body.status !== 'InProgress') break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const monitor = result.headers.get('location') ? await call('GET', result.headers.get('location')) : null;
    return { status: status.body, output: monitor?.body };
  }
  await ok('PUT', group, { location: 'westus2' }, '2021-04-01');
  await ok('PUT', `${group}/providers/Microsoft.Network/virtualNetworks/vnet`, { location: 'westus2', properties: {
    addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: [{ name: 'default', properties: { addressPrefix: '10.0.0.0/24' } }] } }, '2023-09-01');
  const nic = (name, properties = {}) => ok('PUT', `${group}/providers/Microsoft.Network/networkInterfaces/${name}`, { location: 'westus2', properties: {
    ipConfigurations: [{ name: 'ipconfig1', properties: { subnet: { id: subnetId }, ...properties } }] } }, '2023-09-01');
  return { store, compute, origin, call, ok, settle, nic, vm: name => `${group}/providers/Microsoft.Compute/virtualMachines/${name}`,
    disk: name => `${group}/providers/Microsoft.Compute/disks/${name}`, vmss: name => `${group}/providers/Microsoft.Compute/virtualMachineScaleSets/${name}` };
}

/**
 * A fake docker CLI. Containers get sequential IPs; scripts copied with docker cp are captured by their
 * in-container path; onExec(args, script) can return { stdout, stderr } or throw an exec-style error.
 */
export function fakeDocker({ onExec = () => ({ stdout: 'ok\n', stderr: '' }), fail = () => null } = {}) {
  const calls = [], containers = new Map(), scripts = new Map();
  let next = 2;
  async function exec(command, args, options = {}) {
    assert.equal(command, 'docker');
    calls.push({ args: [...args], env: options.env });
    const error = fail(args);
    if (error) throw error;
    const verb = args[0];
    if (verb === 'run' || verb === 'create') {
      const name = args[args.indexOf('--name') + 1], network = args[args.indexOf('--network') + 1];
      containers.set(name, { network, ip: `172.30.0.${next++}`, running: verb === 'run', args: [...args] });
      return { stdout: `${name}\n`, stderr: '' };
    }
    if (verb === 'inspect') {
      const container = containers.get(args.at(-1));
      return { stdout: JSON.stringify({ [container.network]: { IPAddress: container.ip } }), stderr: '' };
    }
    if (verb === 'cp' && !args[1].includes(':')) {
      scripts.set(args[2].split(':').slice(1).join(':'), readFileSync(args[1], 'utf8'));
      return { stdout: '', stderr: '' };
    }
    if (verb === 'rm') containers.delete(args.at(-1));
    if (verb === 'stop') containers.get(args.at(-1)).running = false;
    if (verb === 'start') containers.get(args.at(-1)).running = true;
    if (verb === 'exec' && args.at(-2) === '/bin/bash') return onExec(args, scripts.get(args.at(-1)), options);
    return { stdout: '', stderr: '' };
  }
  const verbs = verb => calls.filter(call => call.args[0] === verb);
  return { exec, calls, containers, scripts, verbs };
}
