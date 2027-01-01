import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { verifyDocumentBrokenRole } from './document-broken-role.mjs';

function fixture({ earlyPublished = 0 } = {}) {
  let clock = 0, absent = false; const calls = [], uploads = [], observed = [];
  const scope = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/pilot/providers/Microsoft.Search/searchServices/pilot-search';
  const expected = { scope, id: `${scope}/providers/Microsoft.Authorization/roleAssignments/11111111-1111-4111-8111-111111111111`,
    principalId: '22222222-2222-4222-8222-222222222222', description: 'globalstack-production-scenarios:test',
    roleDefinitionId: '/subscriptions/00000000-0000-0000-0000-000000000000/providers/Microsoft.Authorization/roleDefinitions/8ebe5a00-799e-43f5-93ac-243d3dce84a7' };
  const role = { id: expected.id, properties: { ...expected, principalType: 'ServicePrincipal', condition: null } };
  delete role.properties.id;
  const state = source => ({ complete: true, documentId: source.body.documentId, blobVersion: `version${source.index}`, scanStatus: 'CLEAN',
    pendingCount: absent && source.index >= earlyPublished ? 1 : 0, deliveredCount: absent && source.index >= earlyPublished ? 0 : 1,
    failedDeliveryAttempts: absent && source.index >= earlyPublished ? 1 : 0,
    logical: { complete: true, revisionId: `revision${source.index}`, logicalSha256: 'retained' },
    engineEvidence: { individualEngineVerified: true, revisionId: `revision${source.index}`, blobVersion: `version${source.index}`,
      engines: [{ engine: 'clamav', status: 'clean' }, { engine: 'yara', status: 'clean' }] } });
  const options = { expected, inventorySource: 'documented-principalId-API', deadline: 10000, restorationDeadline: 20000,
    maxAttempts: 3, propagationDelayMs: 0, now: () => clock, sleep: async ms => { clock += ms; },
    assignmentRequest: async ({ method, body }) => {
      calls.push({ method, body }); if (method === 'DELETE') absent = true;
      if (method === 'PUT') { absent = false; return { status: 201 }; }
      return absent ? { status: 404 } : { status: 200, body: role };
    },
    readAssignmentInventory: async () => ({ status: 200, body: { value: [role] } }),
    healthyControl: async () => ({ uploadStatus: 202, scanStatus: 'CLEAN', matchingSearchResults: 1 }),
    uploadSource: async ({ index }) => {
      const source = { index, status: 202, expectedText: 'roleprobe', body: { documentId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, sha256: createHash('sha256').update('roleprobe').digest('hex'), etag: `"version${index}"` } };
      uploads.push(source); return source;
    },
    readPublicationState: async ({ upload }) => state(upload),
    readDeliveryFailure: async probe => ({ directlyObserved: true, index: 'documents', ...probe, httpStatus: 403 }),
    readRawSearch: async probe => ({ succeeded: true, directlyObserved: true, ...probe, absent: probe.absent ?? false }),
    observe: event => observed.push(event),
  };
  return { options, role, calls, uploads, observed, state };
}

test('actual denied publication recovers through the original assignment and pending document', async () => {
  const f = fixture(), result = await verifyDocumentBrokenRole(f.options);
  assert.equal(result.succeeded, true); assert.equal(result.roleRestored, true); assert.equal(result.qualifiedIndex, 0);
  assert.equal(result.attempts[0].denied.httpStatus, 403); assert.equal(result.recovery[0].state.pendingCount, 0);
  assert.equal(f.uploads.length, 1);
  assert.deepEqual(Object.keys(f.calls.find(call => call.method === 'PUT').body.properties).sort(),
    ['description', 'principalId', 'principalType', 'roleDefinitionId']);
});

test('early publication during role propagation is retained and every probe document is checked after repair', async () => {
  const f = fixture({ earlyPublished: 1 }), result = await verifyDocumentBrokenRole(f.options);
  assert.equal(result.qualifiedIndex, 1); assert.equal(result.attempts[0].outcome, 'published-before-observed-denial');
  assert.equal(result.recovery.length, 2); assert.equal(f.uploads.length, 2);
});

test('a missing index response cannot count as an authorization failure', async () => {
  const f = fixture(), original = f.options.readDeliveryFailure;
  f.options.readDeliveryFailure = async probe => ({ ...await original(probe), httpStatus: 404 });
  await assert.rejects(verifyDocumentBrokenRole(f.options));
  assert.ok(f.calls.some(call => call.method === 'PUT'));
  assert.equal(f.observed.filter(event => event.phase === 'source-upload-accepted').length, 1);
  assert.equal(f.observed.find(event => event.phase === 'actual-delivery-failure').httpStatus, 404);
});

for (const fault of ['another worker grant', 'incomplete inventory']) {
  test(`role mutation is blocked by ${fault}`, async () => {
    const f = fixture();
    f.options.readAssignmentInventory = async () => ({ status: 200, body: fault === 'incomplete inventory'
      ? { value: [f.role], nextLink: 'another-page' }
      : { value: [f.role, { ...f.role, id: f.role.id + '-other' }] } });
    await assert.rejects(verifyDocumentBrokenRole(f.options));
    assert.ok(!f.calls.some(call => call.method === 'DELETE'));
  });
}

test('an uncertain delete still restores the same assignment', async () => {
  const f = fixture(), request = f.options.assignmentRequest;
  f.options.assignmentRequest = async probe => { const result = await request(probe); if (probe.method === 'DELETE') throw Error('Uncertain delete'); return result; };
  await assert.rejects(verifyDocumentBrokenRole(f.options), /Uncertain delete/);
  assert.ok(f.calls.some(call => call.method === 'PUT'));
});

test('a restored assignment response cannot substitute for data-plane recovery', async () => {
  const f = fixture(), original = f.options.readPublicationState;
  f.options.readPublicationState = async probe => ({ ...await original(probe), pendingCount: 1, deliveredCount: 0, failedDeliveryAttempts: 1 });
  await assert.rejects(verifyDocumentBrokenRole(f.options), error => error.code === 'GLOBALSTACK_ROLE_RESTORATION_FAILED');
});

test('role repair cannot replace the committed logical record', async () => {
  const f = fixture(), original = f.options.readPublicationState;
  f.options.readPublicationState = async probe => {
    const value = await original(probe);
    if (f.calls.some(call => call.method === 'PUT')) value.logical.logicalSha256 = 'changed';
    return value;
  };
  await assert.rejects(verifyDocumentBrokenRole(f.options), error => error.code === 'GLOBALSTACK_ROLE_RESTORATION_FAILED');
});

test('published attempts alone never prove an effective role fault', async () => {
  const f = fixture({ earlyPublished: 10 });
  await assert.rejects(verifyDocumentBrokenRole(f.options), /No effective worker Search denial/);
  assert.equal(f.uploads.length, 3); assert.ok(f.calls.some(call => call.method === 'PUT'));
});


test('a paired target must deny the same retained attempt that qualified on Azure', async () => {
  const f = fixture(); f.options.requiredAttemptIndex = 2;
  const result = await verifyDocumentBrokenRole(f.options);
  assert.equal(result.qualifiedIndex, 2); assert.equal(result.attempts.length, 3);
  assert.equal(result.recovery.length, 3);
  assert.ok(result.attempts.every(attempt => attempt.outcome === 'worker-search-write-denied'));
});

test('an earlier denied source cannot substitute for the required paired source', async () => {
  const f = fixture(), original = f.options.readPublicationState;
  f.options.requiredAttemptIndex = 1; f.options.maxAttempts = 2;
  f.options.readPublicationState = async probe => {
    const state = await original(probe);
    return probe.upload.index === 1 ? { ...state, pendingCount: 0, deliveredCount: 1, failedDeliveryAttempts: 0 } : state;
  };
  await assert.rejects(verifyDocumentBrokenRole(f.options), /No effective worker Search denial/);
  assert.equal(f.uploads.length, 2);
  assert.equal(f.observed.filter(event => event.phase === 'source-publication-recovered').length, 2);
});


test('a later actual denial qualifies the same pending source without replacing its first failure', async () => {
  const f = fixture(), original = f.options.readDeliveryFailure;
  let calls = 0;
  f.options.readDeliveryFailure = async probe => ({ ...await original(probe), httpStatus: calls++ === 0 ? null : 403 });
  const result = await verifyDocumentBrokenRole(f.options);
  assert.equal(result.succeeded, true); assert.equal(result.qualifiedIndex, 0);
  assert.equal(result.attempts.length, 1); assert.equal(result.recovery.length, 1);
  assert.equal(result.attempts[0].deliveryFailures[0].httpStatus, null);
  assert.equal(result.attempts[0].deliveryFailures[1].httpStatus, 403);
  assert.equal(result.attempts[0].denied.httpStatus, 403);
});

test('transport failures alone exhaust the bound without proving authorization denial', async () => {
  const f = fixture(), original = f.options.readDeliveryFailure;
  f.options.readDeliveryFailure = async probe => ({ ...await original(probe), httpStatus: null });
  await assert.rejects(verifyDocumentBrokenRole(f.options), /deadline/);
  assert.equal(f.uploads.length, 1);
  assert.equal(f.observed.filter(event => event.phase === 'source-publication-recovered').length, 1);
  assert.ok(f.calls.some(call => call.method === 'PUT'));
});

// The combined runner cannot be run without Docker, so this runs its role-probe block with stand-ins.
test('the combined runner passes the required attempt to the role probe', async () => {
  const source = await readFile(new URL('./document-combined-local.mjs', import.meta.url), 'utf8');
  const declaration = /^const roleRequiredAttempt = .*$/m.exec(source)?.[0] ?? '';
  const block = source.slice(source.indexOf("  if (process.env.LOCAL_DOCUMENT_BROKEN_ROLE === 'true') {"),
    source.indexOf("  if (process.env.LOCAL_DOCUMENT_BROKEN_DATABASE"));
  const AsyncFunction = (async () => {}).constructor;
  const probe = new AsyncFunction('process', 'combinedDocumentScope', 'manifest', 'environment', 'assert', 'evidence',
    'verifyDocumentBrokenRole', `let setupStage;\n${declaration}\n${block}`);
  const options = async attempt => {
    let passed;
    await probe({ env: { LOCAL_DOCUMENT_BROKEN_ROLE: 'true', ...(attempt === undefined ? {} : { LOCAL_DOCUMENT_ROLE_REQUIRED_ATTEMPT: attempt }) } },
      () => ({ w: { identity: '/identity' }, s: { search: '/search' } }), { searchRoles: ['a', 'b'] },
      { request: async () => ({ status: 200, body: { properties: {} } }) }, assert, {}, async value => { passed = value; });
    return passed;
  };
  assert.ok(!('requiredAttemptIndex' in await options()));
  for (const attempt of [0, 1, 2]) assert.equal((await options(String(attempt))).requiredAttemptIndex, attempt);
});
