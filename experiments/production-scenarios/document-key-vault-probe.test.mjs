import test from 'node:test';
import assert from 'node:assert/strict';
import { documentKeyVaultProbeValues, verifyDocumentKeyVaultProbe } from './document-key-vault-probe.mjs';

function fixture({ staleRevocation = 0, siblingAllowed = false } = {}) {
  const runId = '123456abcdef', scope = { role: '/owned/secret/role', allowedSecret: '/owned/secret' };
  const expectedAssignment = { id: scope.role, scope: scope.allowedSecret, principalId: 'owned-worker',
    roleDefinitionId: 'secrets-user', description: `globalstack-production-scenarios:${runId}` };
  const state = { assigned: true, value: documentKeyVaultProbeValues(runId).allowedValue, clock: 0, staleRevocation };
  const calls = [], observations = [];
  const properties = { ...expectedAssignment }; delete properties.id;
  const options = { runId, scope, expectedAssignment, deadline: 10000, restorationDeadline: 20000,
    now: () => state.clock, sleep: async ms => { state.clock += ms; }, observe: item => observations.push(item),
    requestResource: async ({ method, id, body }) => {
      calls.push({ method, id, body });
      if (id === scope.allowedSecret) { assert.equal(method, 'PUT'); state.value = body.properties.value; return { status: 200 }; }
      assert.equal(id, scope.role);
      if (method === 'DELETE') { state.assigned = false; return { status: 204 }; }
      if (method === 'PUT') { state.assigned = true; assert.deepEqual(body.properties, Object.fromEntries(['principalId', 'roleDefinitionId', 'description'].map(key => [key, properties[key]]))); return { status: 201 }; }
      return state.assigned ? { status: 200, body: { id, properties } } : { status: 404 };
    },
    readWorker: async ({ probe, expectedValue }) => {
      const allowed = probe === 'denied' ? siblingAllowed : state.assigned || state.staleRevocation-- > 0;
      const status = allowed ? 200 : 403;
      return { status, body: { probe, upstreamStatus: status, ...(allowed ? { matchesExpected: state.value === expectedValue } : {}) } };
    },
  };
  return { options, state, calls, observations };
}

test('secret probe observes data-plane revocation separately from ARM absence and restores its original state', async () => {
  const f = fixture({ staleRevocation: 2 }), result = await verifyDocumentKeyVaultProbe(f.options);
  assert.equal(result.succeeded, true); assert.equal(result.rotationVerified, true); assert.equal(result.siblingDenied, true);
  assert.equal(result.revocationDenied, true); assert.equal(result.roleRestored, true); assert.equal(result.secretRestored, true);
  assert.equal(f.state.assigned, true); assert.equal(f.state.value, documentKeyVaultProbeValues(f.options.runId).allowedValue);
  assert.ok(f.observations.some(item => item.phase === 'resource-observation' && item.status === 404));
  assert.equal(f.observations.filter(item => item.phase === 'worker-secret-observation' && item.status === 403).length, 2);
  assert.ok(f.state.clock >= 2000);
});

test('a sibling secret read is a semantic failure, not a retryable permission transition', async () => {
  const f = fixture({ siblingAllowed: true });
  await assert.rejects(verifyDocumentKeyVaultProbe(f.options));
  assert.ok(f.calls.every(item => item.method === 'GET')); assert.equal(f.state.assigned, true);
});

test('uncertain secret rotation and grant deletion still restore the original marker and grant', async () => {
  for (const method of ['PUT', 'DELETE']) {
    const f = fixture(), original = f.options.requestResource; let failed = false;
    f.options.requestResource = async input => {
      const result = await original(input);
      if (!failed && input.method === method) { failed = true; throw Error('Synthetic lost mutation acknowledgement'); }
      return result;
    };
    await assert.rejects(verifyDocumentKeyVaultProbe(f.options), /lost mutation acknowledgement/);
    assert.equal(f.state.assigned, true); assert.equal(f.state.value, documentKeyVaultProbeValues(f.options.runId).allowedValue);
  }
});

test('the separate restoration window remains available after revocation observation times out', async () => {
  const f = fixture({ staleRevocation: 100 });
  await assert.rejects(verifyDocumentKeyVaultProbe(f.options), /deadline exhausted/);
  assert.equal(f.state.assigned, true); assert.equal(f.state.value, documentKeyVaultProbeValues(f.options.runId).allowedValue);
});

test('unrelated assignment scope cannot reach the resource transport', async () => {
  const f = fixture(); f.options.expectedAssignment.scope = '/other/secret';
  await assert.rejects(verifyDocumentKeyVaultProbe(f.options)); assert.equal(f.calls.length, 0);
  assert.throws(() => documentKeyVaultProbeValues('other-run'));
});
