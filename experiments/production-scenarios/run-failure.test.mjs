import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { documentDeploymentPlan } from './document-deployment-plan.mjs';
import { documentRunStage, safeRunFailure } from './run-failure.mjs';

test('runner failure evidence retains location without subprocess or secret details', () => {
  const error = Object.assign(new TypeError('secret-password'), {
    code: 'ECONNREFUSED', status: 1, spawnargs: ['secret-password'],
    stderr: 'secret-password', cause: Object.assign(new Error('secret-password'), { code: 'EPIPE' }),
  });
  assert.deepEqual(safeRunFailure(error, 'native-database-start'), {
    stage: 'native-database-start', name: 'TypeError', code: 'ECONNREFUSED', exitStatus: 1,
    cause: { name: 'Error', code: 'EPIPE' },
  });
  assert.ok(!JSON.stringify(safeRunFailure(error, 'native-database-start')).includes('secret-password'));
});

test('unbounded or unexpected diagnostic fields are omitted', () => {
  assert.deepEqual(safeRunFailure({ name: 'secret-password', code: 'https://secret', status: 999 }, 'secret/path'),
    { stage: 'unknown', name: 'Error' });
});

test('every planned deployment step keeps a distinct stage in failure evidence', () => {
  const names = ['deployment-scanner-app', 'native-settlement-scanner-app'];
  assert.deepEqual([documentRunStage('deployment', 'scannerApp'), documentRunStage('native-settlement', 'scannerApp')], names);
  const ids = count => Array.from({ length: count }, randomUUID);
  const manifest = { subscription: '00000000-0000-0000-0000-000000000000', publisher: randomUUID(), group: 'gs-conformance-pilot',
    runId: 'abcdef012345', roles: ids(7), documentRoles: ids(3), searchRoles: ids(5), ingressRoles: ids(2), failureRoles: ids(2),
    keyVaultRead: true, keyVaultReadRole: randomUUID(), operatorFailureQueueRead: true, failureObserverRole: randomUUID(), controlledEgress: true };
  const steps = documentDeploymentPlan(manifest, { tenantId: randomUUID(), scannerAudience: randomUUID(), apiAudience: randomUUID(),
    allowedClientId: randomUUID(), allowedPrincipalId: randomUUID(), location: 'westus2', administratorName: 'pilot' }).map(step => step.stage);
  const stages = steps.flatMap(step => ['deployment', 'native-settlement'].map(phase => documentRunStage(phase, step)));
  for (const stage of stages) assert.equal(safeRunFailure(new Error(), stage).stage, stage);
  assert.equal(new Set(stages).size, stages.length);
});
