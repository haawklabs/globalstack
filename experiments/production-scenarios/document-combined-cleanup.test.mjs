import test from 'node:test';
import assert from 'node:assert/strict';
import { combinedDocumentScope, combinedDocumentCleanupClient, cleanupCombinedDocument, verifyManagedInfrastructureGroup } from './document-combined-cleanup.mjs';

const ids = (start, length) => Array.from({ length }, (_, i) => `22222222-2222-4222-8222-${String(start + i).padStart(12, '0')}`);
const m = { subscription: '00000000-0000-0000-0000-000000000000', group: 'gs-conformance-pilot',
  runId: '123456abcdef', publisher: '11111111-1111-4111-8111-111111111111',
  roles: ids(0, 7), documentRoles: ids(7, 3), searchRoles: ids(10, 5), ingressRoles: ids(15, 2), failureRoles: ids(17, 2) };
const s = combinedDocumentScope(m);
const tags = { project: 'globalstack-production-scenarios', run: m.runId };
function fixture(entries = [], manifest = m) {
  const s = combinedDocumentScope(manifest);
  const live = new Map(entries), calls = [];
  const request = async (method, path) => {
    const id = new URL(path, 'https://management.azure.com').pathname;
    calls.push({ method, id });
    if (id === s.group) return { status: 200, body: {} };
    if (id === `${s.group}/resources`) return { status: 200, body: { value: [...live.keys()]
      .filter(key => !s.deployments.includes(key)).map(key => ({ id: key })) } };
    if (id === s.p.workerFirewalls) return { status: 200, body: { value: [] } };
    if (method === 'DELETE') {
      for (const key of live.keys()) if (key === id || key.startsWith(`${id}/`)) live.delete(key);
      return { status: 202 };
    }
    if (method === 'POST' && id.endsWith('/cancel')) {
      live.get(id.slice(0, -7)).properties.provisioningState = 'Canceled';
      return { status: 202 };
    }
    return live.has(id) ? { status: 200, body: live.get(id) } : { status: 404 };
  };
  return { live, calls, request };
}

test('combined cleanup rejects foreign hosts, group deletion, writes and reused role names', async () => {
  const request = combinedDocumentCleanupClient(m, () => {}, async () => { throw Error('Transport reached'); });
  for (const [method, path] of [['DELETE', s.group], ['PUT', s.w.app], ['GET', 'https://example.invalid' + s.w.app],
    ['DELETE', s.w.app + '-foreign'], ['POST', s.w.app + '/restart']]) {
    await assert.rejects(request(method, path), /owned scope/);
  }
  assert.throws(() => combinedDocumentScope({ ...m, failureRoles: [m.roles[0], m.failureRoles[1]] }), /distinct/);
});

test('combined cleanup is idempotent for an empty preserved group', async () => {
  const f = fixture();
  assert.deepEqual(await cleanupCombinedDocument(m, f.request), {
    resourcesAbsent: true, deploymentsAbsent: true, groupEmpty: true, groupPreserved: true,
  });
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('read-only combined planning accepts a partially created stack without cancelling it', async () => {
  const f = fixture([[s.namespace, { tags }], [s.p.server, { tags }],
    [s.failureDeployment, { properties: { parameters: { runId: { value: m.runId } }, provisioningState: 'Running' } }]]);
  assert.deepEqual(await cleanupCombinedDocument(m, f.request, { planOnly: true }), { ownershipVerified: true });
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('late foreign namespace, deployment or inventory prevents every mutation', async () => {
  for (const entry of [[s.namespace, { tags: { ...tags, run: 'foreign' } }],
    [s.failureDeployment, { properties: { parameters: { runId: { value: 'foreign' } } } }],
    [`${s.group}/providers/Microsoft.Storage/storageAccounts/foreign`, { tags }]]) {
    const f = fixture([[s.w.app, { tags }], entry]);
    await assert.rejects(cleanupCombinedDocument(m, f.request));
    assert.ok(f.calls.every(call => call.method === 'GET'));
    assert.ok(f.live.has(s.w.app));
  }
});

test('combined cleanup cancels deployment, removes partial services and keeps the group', async () => {
  const f = fixture([[s.w.app, { tags }], [s.w.plan, { tags }], [s.namespace, { tags }],
    [s.queue, { properties: {} }], [s.p.server, { tags }], [s.s.search, { tags }],
    [s.failureDeployment, { properties: { parameters: { runId: { value: m.runId } }, provisioningState: 'Running' } }]]);
  await cleanupCombinedDocument(m, f.request, { sleep: async () => {} });
  assert.equal(f.live.size, 0);
  const mutations = f.calls.filter(call => call.method !== 'GET');
  assert.equal(mutations[0].id, s.failureDeployment + '/cancel');
  const deleted = mutations.filter(call => call.method === 'DELETE').map(call => call.id);
  assert.ok(deleted.indexOf(s.w.app) < deleted.indexOf(s.w.plan));
  assert.ok(!deleted.includes(s.group));
});

async function fullFixture() {
  const { workerRoles } = await import('./worker-cleanup.mjs');
  const principal = ids(100, 4), [worker, scanner, ingress, search] = principal;
  const f = fixture(s.resources.map(id => [id, { tags: { ...tags }, properties: {} }]));
  for (const [id, value] of [[s.w.identity, worker], [s.c.scanner, scanner], [s.i.identity, ingress]]) {
    f.live.get(id).properties.principalId = value;
  }
  f.live.get(s.s.search).identity = { principalId: search };
  f.live.get(s.d.topic).identity = { principalId: ids(104, 1)[0] };
  f.live.get(s.d.topic).properties.source = s.d.account;
  f.live.get(s.d.diagnosticContainer).properties.metadata = { ...tags };
  for (const [id, name] of [[s.d.eventSubscription, 'documentUploaded'], [s.d.diagnosticSubscription, 'documentEventDiagnostic']]) {
    f.live.get(id).properties.destination = { properties: { resourceId: `${s.w.app}/functions/${name}` } };
  }
  const grant = (id, scope, who, role) => f.live.set(id, { properties: {
    description: `globalstack-production-scenarios:${m.runId}`, scope, principalId: who,
    roleDefinitionId: `/subscriptions/${m.subscription}/providers/Microsoft.Authorization/roleDefinitions/${role}`,
  } });
  s.w.roles.forEach((id, i) => grant(id, i < 4 ? s.w.storage : s.w.registry, i === 5 ? m.publisher : worker, workerRoles[i]));
  grant(s.c.roles[0], s.w.registry, scanner, workerRoles[4]);
  s.d.roles.forEach((id, i) => grant(id, s.d.account, [m.publisher, worker, ids(104, 1)[0]][i], 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'));
  const searchRoleIds = ['7ca78c08-252a-4471-8644-bb5ff32d4ba0', '8ebe5a00-799e-43f5-93ac-243d3dce84a7',
    '1407120a-92aa-4202-b7e9-c0e197c71c8f', '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1', '1407120a-92aa-4202-b7e9-c0e197c71c8f'];
  s.s.searchRoles.forEach((id, i) => grant(id, i === 3 ? s.s.projection : s.s.search,
    [m.publisher, worker, ingress, search, m.publisher][i], searchRoleIds[i]));
  s.i.roles.forEach((id, i) => grant(id, i === 0 ? s.i.registry : s.i.landing, ingress,
    i === 0 ? workerRoles[4] : 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'));
  s.failureRoles.forEach((id, i) => grant(id, s.queue, worker,
    ['69a216fc-b8fb-44d8-bc22-1f3c2cd27a39', '4f6d3b9b-027b-4f4c-9142-0e5a2a2247e0'][i]));
  for (const id of s.deployments) f.live.set(id, { properties: { provisioningState: 'Succeeded',
    parameters: { runId: { value: m.runId }, serviceName: { value: s.w.service } } } });
  return f;
}

test('complete stack teardown verifies all grants and removes dependencies in order', async () => {
  const f = await fullFixture();
  const transport = combinedDocumentCleanupClient(m, () => {}, async (url, options) => f.request(options.method, url));
  await cleanupCombinedDocument(m, transport, { sleep: async () => {} });
  assert.equal(f.live.size, 0);
  const deleted = f.calls.filter(call => call.method === 'DELETE').map(call => call.id);
  for (const [first, later] of [[s.i.app, s.c.environment], [s.c.app, s.w.registry],
    [s.failureRoles[0], s.namespace], [s.s.searchRoles[3], s.d.account], [s.i.roles[0], s.i.identity]]) {
    assert.ok(deleted.indexOf(first) >= 0 && deleted.indexOf(first) < deleted.indexOf(later));
  }
});

test('a foreign failure-queue grant stops cleanup of the complete stack', async () => {
  const f = await fullFixture();
  f.live.get(s.failureRoles[1]).properties.principalId = ids(999, 1)[0];
  await assert.rejects(cleanupCombinedDocument(m, f.request), /Failure role principal mismatch/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('a resource appearing during cancellation is verified before deletion', async () => {
  const f = fixture([[s.failureDeployment, { properties: {
    parameters: { runId: { value: m.runId } }, provisioningState: 'Running',
  } }]]);
  const request = async (method, path) => {
    const result = await f.request(method, path);
    if (method === 'POST') f.live.set(s.namespace, { tags: { ...tags, run: 'foreign' } });
    return result;
  };
  await assert.rejects(cleanupCombinedDocument(m, request, { sleep: async () => {} }), /run mismatch/);
  assert.ok(!f.calls.some(call => call.method === 'DELETE'));
});

test('controlled egress cleanup validates ownership and waits for environment deletion', async () => {
  const enabled = { ...m, controlledEgress: true }, scope = combinedDocumentScope(enabled);
  const network = [scope.egress.network, scope.egress.nat, scope.egress.ip];
  const foreign = fixture([[s.w.app, { tags }], [scope.egress.nat, { tags: { ...tags, run: 'foreign' } }]]);
  await assert.rejects(cleanupCombinedDocument(enabled, foreign.request), /Egress resource run/);
  assert.ok(foreign.calls.every(call => call.method === 'GET'));
  const foreignChild = fixture([[scope.egress.network, { tags, properties: { subnets: [{ name: 'foreign' }] } }]]);
  await assert.rejects(cleanupCombinedDocument(enabled, foreignChild.request), /Unexpected child subnet/);
  assert.ok(foreignChild.calls.every(call => call.method === 'GET'));
  const f = fixture([[s.c.environment, { tags, properties: { infrastructureResourceGroup: scope.egress.managedGroup.split('/').at(-1) } }], ...network.map(id => [id, { tags }])]);
  let pendingReads = 0;
  await cleanupCombinedDocument(enabled, async (method, path) => {
    const id = path.split('?')[0];
    if (id === s.c.environment && method === 'GET' && pendingReads > 0) {
      pendingReads--;
      return { status: 200, body: { tags, properties: { provisioningState: 'ScheduledForDelete' } } };
    }
    if (id === s.c.environment && method === 'DELETE') pendingReads = 2;
    if (id === scope.egress.network && method === 'DELETE') assert.equal(pendingReads, 0);
    return f.request(method, path);
  }, { sleep: async () => {} });
  assert.equal(f.live.size, 0);
  const deleted = f.calls.filter(call => call.method === 'DELETE').map(call => call.id);
  assert.ok(deleted.indexOf(scope.egress.network) < deleted.indexOf(scope.egress.nat));
  assert.ok(deleted.indexOf(scope.egress.nat) < deleted.indexOf(scope.egress.ip));
});

test('managed infrastructure group is read-only and cleanup waits for its absence', async () => {
  const enabled = { ...m, controlledEgress: true }, scope = combinedDocumentScope(enabled);
  const f = fixture();
  let reads = 0;
  const transport = combinedDocumentCleanupClient(enabled, () => {}, async (url, options) => {
    if (new URL(url).pathname === scope.egress.managedGroup) {
      reads++;
      return { status: reads < 3 ? 200 : 404, body: {} };
    }
    return f.request(options.method, url);
  });
  for (const method of ['DELETE', 'PUT', 'PATCH']) {
    await assert.rejects(transport(method, scope.egress.managedGroup), /owned scope/);
  }
  await assert.rejects(transport('GET', scope.egress.managedGroup + '-foreign'), /owned scope/);
  const result = await cleanupCombinedDocument(enabled, transport, { sleep: async () => {} });
  assert.equal(reads, 3);
  assert.equal(result.managedInfrastructureGroupAbsent, true);
});

test('unreadable managed infrastructure prevents cleanup confirmation', async () => {
  const enabled = { ...m, controlledEgress: true }, scope = combinedDocumentScope(enabled);
  const f = fixture();
  await assert.rejects(cleanupCombinedDocument(enabled, (method, path) =>
    path.split('?')[0] === scope.egress.managedGroup ? { status: 403 } : f.request(method, path)),
  /Combined cleanup read failed/);
});

test('unexpected managed infrastructure name fails verification', () => {
  const enabled = { ...m, controlledEgress: true }, scope = combinedDocumentScope(enabled);
  verifyManagedInfrastructureGroup(enabled, { properties: { infrastructureResourceGroup: scope.egress.managedGroup.split('/').at(-1) } });
  for (const name of [undefined, 'foreign']) {
    assert.throws(() => verifyManagedInfrastructureGroup(enabled, { properties: { infrastructureResourceGroup: name } }), /retained cleanup scope/);
  }
});

test('managed group mismatch survives environment deletion and cleanup retries', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-cleanup-mismatch-'));
  try {
    const enabled = { ...m, controlledEgress: true, cleanupMismatchPath: join(directory, 'mismatch.json') };
    const f = fixture([[s.c.environment, { tags, properties: { infrastructureResourceGroup: 'unexpected-managed' } }],
      [s.w.plan, { tags }]]);
    await assert.rejects(cleanupCombinedDocument(enabled, f.request, { sleep: async () => {} }), /cleanup incomplete/);
    assert.equal(f.live.size, 0);
    const retained = JSON.parse(await readFile(enabled.cleanupMismatchPath));
    assert.equal(retained.observedName, 'unexpected-managed');
    await assert.rejects(cleanupCombinedDocument(enabled, f.request), /Unresolved managed infrastructure mismatch/);
    assert.ok(f.calls.filter(call => call.method === 'DELETE').every(call => !call.id.endsWith('unexpected-managed')));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('deletion-time omitted managed group requires evidence loaded after the watchdog manifest', async t => {
  const { mkdtemp, readFile, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { retainManagedInfrastructureAssociation, verifyCleanupManagedInfrastructureGroup } = await import('./document-combined-cleanup.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'gs-managed-association-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const enabled = { ...m, controlledEgress: true, managedAssociationPath: join(directory, 'association.json'),
    cleanupMismatchPath: join(directory, 'mismatch.json') };
  const watchdogManifest = JSON.parse(JSON.stringify(enabled));
  const scope = combinedDocumentScope(enabled);
  const environment = { id: scope.c.environment, tags, properties: { provisioningState: 'Succeeded',
    infrastructureResourceGroup: scope.egress.managedGroup.split('/').at(-1) } };
  const deleting = { ...environment, properties: { provisioningState: 'ScheduledForDelete' } };
  await assert.rejects(verifyCleanupManagedInfrastructureGroup(watchdogManifest, deleting), /ENOENT/);
  await retainManagedInfrastructureAssociation(enabled, environment);
  const evidence = JSON.parse(await readFile(enabled.managedAssociationPath, 'utf8'));
  await verifyCleanupManagedInfrastructureGroup(watchdogManifest, deleting);
  const f = fixture([[scope.c.environment, deleting]]);
  const result = await cleanupCombinedDocument(watchdogManifest, f.request);
  assert.equal(result.managedInfrastructureGroupAbsent, true);
  assert.ok(!f.calls.some(call => call.method === 'DELETE' && call.id === scope.egress.managedGroup));
  for (const value of [
    { ...deleting, properties: { provisioningState: 'Succeeded' } },
    { ...deleting, properties: { provisioningState: 'Deleting' } },
    { ...deleting, properties: { provisioningState: 'ScheduledForDelete', infrastructureResourceGroup: 'foreign-group' } },
  ]) await assert.rejects(verifyCleanupManagedInfrastructureGroup(enabled, value));
  for (const changes of [{ runId: 'foreign' }, { environmentId: scope.c.environment + '-foreign' },
    { managedGroupId: scope.egress.managedGroup + '-foreign' }, { observedName: 'foreign' },
    { observedState: 'ScheduledForDelete' }, { observedAt: 'not-a-date' }]) {
    await writeFile(enabled.managedAssociationPath, JSON.stringify({ ...evidence, ...changes }));
    await assert.rejects(verifyCleanupManagedInfrastructureGroup(enabled, deleting));
  }
  await writeFile(enabled.managedAssociationPath, '{invalid-json');
  await assert.rejects(verifyCleanupManagedInfrastructureGroup(enabled, deleting));
});

test('cleanup retains a healthy environment association after its enclosing deployment failed', async t => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { verifyCleanupManagedInfrastructureGroup } = await import('./document-combined-cleanup.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'gs-failed-deployment-association-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manifest = { ...m, controlledEgress: true, managedAssociationPath: join(directory, 'association.json') };
  const scope = combinedDocumentScope(manifest);
  const environment = { id: scope.c.environment, tags, properties: { provisioningState: 'Succeeded',
    infrastructureResourceGroup: scope.egress.managedGroup.split('/').at(-1) } };
  await verifyCleanupManagedInfrastructureGroup(manifest, environment);
  const retained = JSON.parse(await readFile(manifest.managedAssociationPath));
  assert.equal(retained.observedState, 'Succeeded');
  assert.equal(retained.environmentId, environment.id);
  await verifyCleanupManagedInfrastructureGroup(manifest, { ...environment,
    properties: { provisioningState: 'ScheduledForDelete' } });
  for (const invalid of [{ ...environment, id: environment.id + '-foreign' },
    { ...environment, tags: { ...tags, run: 'foreign' } }]) {
    await assert.rejects(verifyCleanupManagedInfrastructureGroup(manifest, invalid));
  }
  assert.deepEqual(JSON.parse(await readFile(manifest.managedAssociationPath)), retained);
});

test('retained fresh-group manifests recover owned resources while preserving the group and setup grants', async () => {
  const manifest = JSON.parse(JSON.stringify({ ...m, group: 'gs-conformance-pilot-a1b2c3d4' }));
  const scope = combinedDocumentScope(manifest);
  assert.ok(scope.resources.every(id => id.startsWith(scope.group + '/')));
  const f = fixture([[scope.w.plan, { tags, properties: { provisioningState: 'Succeeded' } }]], manifest);
  await cleanupCombinedDocument(manifest, f.request, { sleep: async () => {} });
  assert.equal(f.live.size, 0);
  assert.ok(f.calls.some(call => call.method === 'DELETE' && call.id === scope.w.plan));
  assert.ok(!f.calls.some(call => call.method !== 'GET' && call.id === scope.group));
});

test('recovery removes unused egress before waiting for final environment absence', async () => {
  const enabled = { ...m, controlledEgress: true }, scope = combinedDocumentScope(enabled);
  const environment = { id: scope.c.environment, tags, properties: { provisioningState: 'ScheduledForDelete',
    infrastructureResourceGroup: scope.egress.managedGroup.split('/').at(-1),
    vnetConfiguration: { infrastructureSubnetId: scope.egress.subnet } } };
  const network = { id: scope.egress.network, tags, properties: { virtualNetworkPeerings: [],
    subnets: [{ name: 'container-apps', id: scope.egress.subnet }] } };
  const f = fixture([[scope.c.environment, environment], [scope.egress.network, network],
    [scope.egress.nat, { tags }], [scope.egress.ip, { tags }]], enabled);
  let environmentDeleteRequests = 0, confirmedAfterEgress = false;
  const result = await cleanupCombinedDocument(enabled, async (method, path) => {
    const id = path.split('?')[0];
    if (method === 'DELETE' && id === scope.c.environment) { environmentDeleteRequests++; return { status: 202 }; }
    if (method === 'DELETE' && id === scope.egress.ip) {
      assert.ok(f.live.has(scope.c.environment), 'Expected environment to remain pending during egress deletion');
      assert.ok(!f.live.has(scope.egress.network) && !f.live.has(scope.egress.nat));
      const response = await f.request(method, path); f.live.delete(scope.c.environment);
      confirmedAfterEgress = true; return response;
    }
    return f.request(method, path);
  }, { sleep: async () => {} });
  assert.equal(environmentDeleteRequests, 2); assert.equal(confirmedAfterEgress, true);
  assert.equal(result.resourcesAbsent, true); assert.equal(f.live.size, 0);
});

function keyVaultFixture() {
  const manifest = { ...m, keyVaultRead: true, keyVaultReadRole: ids(900, 1)[0] };
  const scope = combinedDocumentScope(manifest), principal = ids(901, 1)[0];
  const f = fixture([
    [scope.w.identity, { tags, properties: { principalId: principal } }],
    [scope.keyVault.vault, { tags, properties: {} }],
    ...[scope.keyVault.allowedSecret, scope.keyVault.deniedSecret].map(id => [id, { properties: {} }]),
    [scope.keyVault.role, { properties: { principalId: principal, scope: scope.keyVault.allowedSecret,
      roleDefinitionId: `/subscriptions/${m.subscription}/providers/Microsoft.Authorization/roleDefinitions/4633458b-17de-408a-b874-0445c86b69e6`,
      description: `globalstack-production-scenarios:${m.runId}` } }],
    [scope.keyVault.deployment, { properties: { provisioningState: 'Succeeded', parameters: { runId: { value: m.runId } } } }],
  ], manifest);
  return { ...f, manifest, scope };
}

test('optional Key Vault cleanup removes its grant and vault, then verifies child absence', async () => {
  const f = keyVaultFixture();
  const transport = combinedDocumentCleanupClient(f.manifest, () => {}, async (url, options) => f.request(options.method, url));
  await cleanupCombinedDocument(f.manifest, transport, { sleep: async () => {} });
  assert.equal(f.live.size, 0);
  const removed = f.calls.filter(call => call.method === 'DELETE').map(call => call.id);
  for (const key of ['role', 'vault', 'deployment']) {
    assert.ok(removed.includes(f.scope.keyVault[key]), `Missing teardown of ${key}`);
  }
  assert.ok(removed.indexOf(f.scope.keyVault.role) < removed.indexOf(f.scope.keyVault.vault));
  for (const id of [f.scope.keyVault.allowedSecret, f.scope.keyVault.deniedSecret]) {
    assert.equal(f.live.has(id), false);
    assert.ok(!removed.includes(id), 'ARM secret DELETE is unsupported; teardown must remove the vault');
  }
  assert.ok(removed.indexOf(f.scope.keyVault.role) < removed.indexOf(f.scope.w.identity));
});

test('foreign Key Vault ownership or a changed secret grant prevents every cleanup mutation', async () => {
  for (const change of [
    f => { f.live.get(f.scope.keyVault.vault).tags = { ...tags, run: 'foreign' }; },
    f => { f.live.get(f.scope.keyVault.role).properties.principalId = ids(902, 1)[0]; },
    f => { f.live.get(f.scope.keyVault.role).properties.scope = f.scope.keyVault.deniedSecret; },
    f => { f.live.get(f.scope.keyVault.role).properties.condition = 'unexpected'; },
  ]) {
    const f = keyVaultFixture(); change(f);
    await assert.rejects(cleanupCombinedDocument(f.manifest, f.request));
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
});

test('optional Key Vault roles cannot reuse another component grant or accept an untyped switch', () => {
  assert.equal(combinedDocumentScope(m).keyVault, null);
  assert.throws(() => combinedDocumentScope({ ...m, keyVaultRead: 'true' }));
  assert.throws(() => combinedDocumentScope({ ...m, keyVaultRead: true }));
  assert.throws(() => combinedDocumentScope({ ...m, keyVaultRead: true, keyVaultReadRole: m.roles[0] }), /distinct/);
});
