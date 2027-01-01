import assert from 'node:assert/strict';
import test from 'node:test';
import { AksClusterManager } from '../../azure-data-plane/src/aks-cluster-manager.mjs';

test('AKS node metadata and image label updates invoke kubectl directly without shell interpolation', async () => {
  const calls = [];
  const manager = Object.create(AksClusterManager.prototype);
  manager.docker = { getContainer: name => ({ name }) };
  manager.execCommand = async (container, command) => {
    calls.push({ container: container.name, command });
    return { exitCode: 0, output: '' };
  };
  manager.poolAssignments = () => [{ nodeName: 'agent-0' }];
  manager.persistRuntimePoolCount = () => {};

  const entry = {
    ready: true,
    readyPromise: Promise.resolve(),
    serverContainerName: 'aks-server',
    nodeAssignments: { 'agent-0': { nodeName: 'agent-0', poolName: 'user' } },
    agentPools: [{ name: 'user', mode: 'User', type: 'VirtualMachineScaleSets', vmSize: 'Standard_DS2_v2', osType: 'Linux', nodeImageVersion: 'AKSUbuntu$(id)' }],
  };
  manager.clustersById = new Map([['/clusters/c1', entry]]);
  manager.turns = new Map();

  await manager.refreshPoolNodeMetadata(entry, {
    name: 'user', mode: 'User', type: 'VirtualMachineScaleSets', vmSize: 'Standard_DS2_v2',
    osType: 'Linux', nodeImageVersion: 'AKSUbuntu$(id)', availabilityZones: ['1;touch /tmp/pwn'],
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command[0], 'kubectl');
  assert.ok(!calls[0].command.includes('sh'));
  assert.ok(calls[0].command.includes('kubernetes.azure.com/node-image-version=AKSUbuntu$(id)'));

  const upgraded = await manager.upgradeNodeImageVersion({ id: '/clusters/c1', name: 'c1' }, 'user');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].command[0], 'kubectl');
  assert.ok(!calls[1].command.includes('sh'));
  assert.ok(calls[1].command.includes(`kubernetes.azure.com/node-image-version=${upgraded.nodeImageVersion}`));
});

test('failed node labeling leaves the pool image unchanged for a retry', async () => {
  const manager = Object.create(AksClusterManager.prototype);
  manager.docker = { getContainer: () => ({}) };
  const pool = { name: 'user', nodeImageVersion: 'Ubuntu.1' };
  const nodes = ['first', 'second'].map(nodeName => ({ nodeName, nodeImageVersion: pool.nodeImageVersion }));
  const entry = { ready: true, nodeAssignments: Object.fromEntries(nodes.map(node => [node.nodeName, node])), agentPools: [pool] };
  manager.clustersById = new Map([['/clusters/c1', entry]]);
  manager.turns = new Map();
  manager.poolAssignments = () => nodes;
  let persisted;
  manager.persistRuntimePoolCount = (_entry, _name, update) => { persisted = update; };
  let attempts = 0;
  manager.execCommand = async () => ({ exitCode: ++attempts === 2 ? 1 : 0, output: '' });
  const upgrade = () => manager.upgradeNodeImageVersion({ id: '/clusters/c1', name: 'c1' }, 'user');
  await assert.rejects(upgrade, /image label update failed/);
  assert.equal(persisted, undefined);
  assert.equal(pool.nodeImageVersion, 'Ubuntu.1');
  assert.deepEqual(nodes.map(node => node.nodeImageVersion), ['Ubuntu.1', 'Ubuntu.1']);
  await upgrade();
  assert.equal(persisted.nodeImageVersion, 'Ubuntu.2');
  assert.deepEqual(nodes.map(node => node.nodeImageVersion), ['Ubuntu.2', 'Ubuntu.2']);
});
