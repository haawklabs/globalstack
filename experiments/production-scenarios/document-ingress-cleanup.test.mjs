import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanupIngress, ingressCleanupClient, ingressScope } from './document-ingress-cleanup.mjs';

const m = { subscription: '00000000-0000-0000-0000-000000000000', group: 'gs-conformance-pilot',
  runId: '012345abcdef', ingressRoles: ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'] };
const s = ingressScope(m), principal = '33333333-3333-4333-8333-333333333333';
function fixture() {
  const tags = { project: 'globalstack-production-scenarios', run: m.runId };
  const state = new Map([s.app, s.identity, s.registry, s.storage].map(id => [id, { tags, properties: { principalId: principal } }]));
  state.set(s.auth, { properties: {} });
  s.roles.forEach((id, index) => state.set(id, { properties: { principalId: principal,
    scope: [s.registry, s.landing][index], description: `${tags.project}:${m.runId}`,
    roleDefinitionId: `/subscriptions/${m.subscription}/providers/Microsoft.Authorization/roleDefinitions/${[
      '7f951dda-4ed3-4680-a7ca-43fe172d538d', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'][index]}` } }));
  s.deployments.forEach(id => state.set(id, { properties: {
    provisioningState: 'Running', parameters: { runId: { value: m.runId } } } }));
  const calls = [];
  const request = async (method, path) => {
    const id = new URL(path, 'https://management.azure.com').pathname;
    calls.push([method, id]);
    if (id === s.group) { assert.equal(method, 'GET'); return { status: 200, body: {} }; }
    if (method === 'GET') return state.has(id) ? { status: 200, body: structuredClone(state.get(id)) } : { status: 404 };
    if (method === 'POST' && id.endsWith('/cancel')) {
      state.get(id.slice(0, -7)).properties.provisioningState = 'Canceled'; return { status: 202 };
    }
    if (method === 'DELETE') {
      assert.ok(s.owned.includes(id), 'Shared resource must not be deleted');
      state.delete(id);
      if (id === s.app) state.delete(s.auth);
      return { status: 202 };
    }
    throw new Error(`Unexpected ${method} ${id}`);
  };
  return { state, calls, request };
}

test('ingress cleanup rejects deletion of shared dependencies and other endpoints', async () => {
  const client = ingressCleanupClient(m, () => {}, async () => { throw new Error('Escaped allowlist'); });
  for (const id of [s.group, s.registry, s.identity, s.storage, 'https://untrusted.example/']) {
    await assert.rejects(client('DELETE', id), /escaped its owned scope/);
  }
  await assert.rejects(client('PUT', s.app), /escaped its owned scope/);
});

test('ingress ownership planning never cancels a running deployment', async () => {
  const { request, calls } = fixture();
  assert.deepEqual(await cleanupIngress(m, request, { planOnly: true }), { ownershipVerified: true });
  assert.ok(calls.every(([method]) => method === 'GET'));
});

test('late foreign role or identity prevents all mutations', async () => {
  for (const mode of ['role', 'identity', 'deployment']) {
    const { request, calls, state } = fixture();
    if (mode === 'role') state.get(s.roles[1]).properties.principalId = m.ingressRoles[0];
    if (mode === 'identity') state.get(s.identity).tags = { project: 'foreign', run: m.runId };
    if (mode === 'deployment') state.get(s.deployments.at(-1)).properties.parameters.runId.value = 'foreign';
    await assert.rejects(cleanupIngress(m, request), /mismatch/);
    assert.ok(calls.every(([method]) => method === 'GET'));
  }
});

test('ingress cleanup cancels deployments and removes app and grants while preserving dependencies', async () => {
  const { request, calls, state } = fixture();
  assert.deepEqual(await cleanupIngress(m, request, { sleep: async () => {} }), {
    resourcesAbsent: true, deploymentsAbsent: true, sharedResourcesPreserved: true, groupPreserved: true,
  });
  assert.deepEqual([...state.keys()].sort(), [s.identity, s.registry, s.storage].sort());
  const firstMutation = calls.findIndex(([method]) => method !== 'GET');
  assert.ok(calls.slice(0, firstMutation).some(([, id]) => id === s.roles[1]));
  assert.ok(calls.findIndex(([method, id]) => method === 'DELETE' && id === s.app)
    < calls.findIndex(([method, id]) => method === 'DELETE' && id === s.roles[0]));
});

test('ingress cleanup succeeds after an already completed teardown', async () => {
  const { request, state } = fixture();
  s.owned.forEach(id => state.delete(id));
  assert.equal((await cleanupIngress(m, request, { sleep: async () => {} })).resourcesAbsent, true);
});
