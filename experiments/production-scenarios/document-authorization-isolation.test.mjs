import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDocumentAuthorizationIsolation } from './document-authorization-isolation.mjs';

const documentId = '11111111-1111-4111-8111-111111111111', tenant = '22222222-2222-4222-8222-222222222222';
const subject = '33333333-3333-4333-8333-333333333333', revision = 'a'.repeat(64);
function fixture({ fault, overwrite = false, failRestore = false } = {}) {
  const baseline = { directlyObserved: true, documentId, revisionId: revision, scanStatus: 'CLEAN', undeliveredOutbox: 0,
    sql: { tenantId: tenant, ownerId: subject, readGroups: [] },
    search: { document_id: documentId, revision_id: revision, scan_status: 'CLEAN', tenant_id: tenant, owner_id: subject, read_groups: [] } };
  let current = structuredClone(baseline), active, reads = 0, restored = 0, clock = Date.now();
  const visible = value => value === 'sql'
    ? current.sql.tenantId === tenant && current.sql.ownerId === subject
    : current.search.tenant_id === tenant && current.search.owner_id === subject;
  return { get restored() { return restored; }, get current() { return current; }, baseline,
    options: { documentId, revisionId: revision, query: 'isolationfixture', principal: { tenant, subject, groups: [] },
      deadline: clock + 180000, now: () => clock, sleep: async ms => { clock += ms; },
      readState: async () => { if (active && overwrite && ++reads === 2) current = structuredClone(baseline); return structuredClone(current); },
      applyMutation: async mutation => {
        active = mutation; reads = 0;
        current[mutation.layer][mutation.layer === 'sql' ? (mutation.kind === 'owner' ? 'ownerId' : 'tenantId')
          : (mutation.kind === 'owner' ? 'owner_id' : 'tenant_id')] = mutation.value;
      },
      restoreMutation: async () => { restored++; if (failRestore) throw Error('Conditional restoration failed'); current = structuredClone(baseline); active = undefined; },
      request: async path => {
        if (active && fault) return fault;
        if (path.startsWith('/documents/')) return visible('sql')
          ? { status: 200, body: { documentId, revision_id: revision } }
          : { status: 404, body: { error: 'document_not_found' } };
        return { status: 200, body: { results: visible('sql') && visible('search') ? [{ documentId, revisionId: revision }] : [] } };
      } },
  };
}

test('isolates SQL and Search authorization and restores every controlled fixture', async () => {
  const f = fixture(), result = await verifyDocumentAuthorizationIsolation(f.options);
  assert.equal(result.succeeded, true); assert.equal(f.restored, 4);
  assert.deepEqual(f.current, f.baseline);
  for (const layer of ['sql', 'search']) for (const kind of ['owner', 'tenant']) {
    const event = result.events.find(event => event.phase === `${layer}-${kind}-denied`);
    assert.equal(event.value.directStatus, layer === 'sql' ? 404 : 200);
    assert.equal(event.value.queryStatus, 200); assert.equal(event.value.matchingResults, 0);
  }
});

for (const fault of [{ status: 401, body: {} }, { status: 503, body: {} }, { status: 404, body: { error: 'dependency_failed' } }]) {
  test(`HTTP ${fault.status} failure cannot qualify isolation and still restores metadata`, async () => {
    const f = fixture({ fault });
    await assert.rejects(verifyDocumentAuthorizationIsolation(f.options));
    assert.equal(f.restored, 1); assert.deepEqual(f.current, f.baseline);
  });
}

test('detects a concurrent metadata overwrite rather than claiming a denial fixture stayed active', async () => {
  const f = fixture({ overwrite: true });
  await assert.rejects(verifyDocumentAuthorizationIsolation(f.options));
  assert.equal(f.restored, 1); assert.deepEqual(f.current, f.baseline);
});

test('failed restoration prevents later isolation phases', async () => {
  const f = fixture({ failRestore: true });
  await assert.rejects(verifyDocumentAuthorizationIsolation(f.options), /Conditional restoration failed/);
  assert.equal(f.restored, 1);
});

test('missing or unindexed baseline cannot qualify authorization', async () => {
  const f = fixture(); f.options.readState = async () => ({ ...f.baseline, search: {} });
  await assert.rejects(verifyDocumentAuthorizationIsolation(f.options));
  assert.equal(f.restored, 0);
});

test('reserves restoration time when an applied fixture exhausts its observation window', async () => {
  const f = fixture();
  const apply = f.options.applyMutation;
  let elapsed = 0;
  const now = f.options.now;
  f.options.now = () => now() + elapsed;
  f.options.applyMutation = async mutation => { await apply(mutation); elapsed = 151000; };
  await assert.rejects(verifyDocumentAuthorizationIsolation(f.options), /deadline exhausted/);
  assert.equal(f.restored, 1); assert.deepEqual(f.current, f.baseline);
});

test('normal callbacks receive the earlier cutoff and restoration receives the outer deadline', async () => {
  const f = fixture(), cutoffs = [], reads = f.options.readState, apply = f.options.applyMutation, restore = f.options.restoreMutation;
  f.options.readState = async options => { cutoffs.push(options.deadline); return reads(options); };
  f.options.applyMutation = async mutation => { assert.equal(mutation.deadline, f.options.deadline - 30000); return apply(mutation); };
  f.options.restoreMutation = async mutation => { assert.equal(mutation.deadline, f.options.deadline); return restore(mutation); };
  f.options.foreignOwner = '44444444-4444-4444-8444-444444444444';
  f.options.foreignTenant = '55555555-5555-4555-8555-555555555555';
  const result = await verifyDocumentAuthorizationIsolation(f.options);
  assert.equal(result.foreignOwner, f.options.foreignOwner); assert.equal(result.foreignTenant, f.options.foreignTenant);
  assert.ok(cutoffs.includes(f.options.deadline - 30000)); assert.ok(cutoffs.includes(f.options.deadline));
});
