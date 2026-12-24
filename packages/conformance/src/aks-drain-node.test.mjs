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

test('a failed AKS delete retains the node assignment for retry', async () => {
  const manager = Object.create(AksClusterManager.prototype);
  manager.docker = { getContainer: () => ({}) };
  const assignment = { nodeName: 'worker', containerName: 'agent' };
  const entry = { agentContainerNames: ['agent'], nodeAssignments: { worker: assignment } };
  let removed = false;
  manager.removeContainer = async () => { removed = true; };
  manager.execCommand = async () => ({ exitCode: 1 });
  await assert.rejects(manager.removeAgentNode(entry, assignment), /node deletion failed/);
  assert.equal(removed, false);
  assert.equal(entry.nodeAssignments.worker, assignment);
  manager.execCommand = async (_container, args) => ({ exitCode: args.includes('drain') ? 1 : 0 });
  manager.waitForNodeAbsent = async () => assert.equal(entry.nodeAssignments.worker, assignment);
  await manager.removeAgentNode(entry, assignment);
  assert.ok(removed);
  assert.deepEqual(entry.agentContainerNames, []);
  assert.deepEqual(entry.nodeAssignments, {});
});
