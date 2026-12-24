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
