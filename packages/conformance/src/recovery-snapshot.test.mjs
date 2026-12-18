import assert from 'node:assert/strict';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { deploymentRecoverySnapshots, recoveryTarget, rememberDeployment } from '../../azure-control-plane/src/deployment-recovery.mjs';

const scope = { subscriptionId: '00000000-0000-0000-0000-000000000000', resourceGroupName: 'demo', deploymentName: 'candidate' };
const input = name => ({ mode: 'Incremental', template: { resources: [
  { type: 'Microsoft.Network/networkSecurityGroups', name, location: 'eastus', properties: {} },
] } });
function write(store, deploymentName, properties) {
  const record = store.putDeployment({ ...scope, deploymentName, body: {
    properties: { provisioningState: 'Succeeded', timestamp: '2026-01-01T00:00:00Z' },
  } });
  rememberDeployment(store.deployments.get(record.id.toLowerCase()), properties);
}
const select = store => recoveryTarget(store, scope, { ...input('candidate'), onErrorDeployment: { type: 'LastSuccessful' } });

test('only private restore rebinds the latest overwritten deployment despite tied timestamps', () => {
  const source = new ResourceStore();
  write(source, 'first', input('old'));
  write(source, 'second', input('other'));
  write(source, 'first', input('private-input'));
  const saved = structuredClone(deploymentRecoverySnapshots(source).captureSnapshot());
  const document = JSON.stringify(serializeState(source));
  assert.ok(!document.includes('private-input'));
  const next = new ResourceStore();
  restoreState(next, document);
  assert.equal(select(next), null);
  deploymentRecoverySnapshots(next).restoreSnapshot(saved);
  assert.equal(select(next).properties.template.resources[0].name, 'private-input');
  write(next, 'new', input('later'));
  assert.equal(select(next).name, 'new');
  write(next, 'unsupported', {});
  const copy = new ResourceStore();
  restoreState(copy, serializeState(next));
  deploymentRecoverySnapshots(copy).restoreSnapshot(deploymentRecoverySnapshots(next).captureSnapshot());
  assert.equal(select(copy), null);
  copy.deleteDeployment({ ...scope, deploymentName: 'first' });
  assert.throws(() => deploymentRecoverySnapshots(copy).restoreSnapshot(saved), /mismatch/);
});
