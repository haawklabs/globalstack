import assert from 'node:assert/strict';
import test from 'node:test';
import { AksClusterManager } from '../../azure-data-plane/src/aks-cluster-manager.mjs';

test('removeAgentNode invokes kubectl drain and delete directly without shell interpolation', async () => {
  const calls = [];
  const manager = Object.create(AksClusterManager.prototype);
  manager.docker = { getContainer: name => ({ name }) };
  manager.execCommand = async (_container, command) => { calls.push(command); return { exitCode: 0, output: '' }; };
  manager.removeContainer = async () => {};
  manager.waitForNodeAbsent = async () => {};

  const entry = {
    serverContainerName: 'aks-server',
    agentContainerNames: ['agent-c1'],
    nodeAssignments: { 'agent-$(id)': { nodeName: 'agent-$(id)', containerName: 'agent-c1' } },
  };
  await manager.removeAgentNode(entry, entry.nodeAssignments['agent-$(id)']);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], 'kubectl');
  assert.equal(calls[0][3], 'drain');
  assert.equal(calls[0][4], 'agent-$(id)');
  assert.equal(calls[1][0], 'kubectl');
  assert.equal(calls[1][3], 'delete');
  assert.equal(calls[1][5], 'agent-$(id)');
  assert.ok(calls.every(cmd => !cmd.includes('sh')));
});
