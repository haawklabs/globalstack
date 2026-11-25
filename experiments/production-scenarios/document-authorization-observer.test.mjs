import assert from 'node:assert/strict';
import test from 'node:test';
import { createDocumentAuthorizationObserver } from './document-authorization-observer.mjs';

const documentId = '11111111-1111-4111-8111-111111111111', revisionId = 'a'.repeat(64);
const tenant = '22222222-2222-4222-8222-222222222222', owner = '33333333-3333-4333-8333-333333333333';
const foreign = '44444444-4444-4444-8444-444444444444';
function fixture({ uncertain = false } = {}) {
  const baseline = { sql: { tenantId: tenant, ownerId: owner, readGroups: [] },
    search: { document_id: documentId, revision_id: revisionId, scan_status: 'CLEAN', tenant_id: tenant, owner_id: owner, read_groups: [] } };
  let search = structuredClone(baseline.search), writes = 0;
  const observer = createDocumentAuthorizationObserver({ documentId, revisionId,
    withDatabase: async (_options, read) => read({ query: async () => ({ rows: [{ document_id: documentId,
      document_tenant: tenant, access_tenant: tenant, owner_id: owner, read_groups: [], revision_id: revisionId, scan_status: 'CLEAN', pending: '0' }] }) }),
    requestSearch: async (path, options) => {
      if (path.includes('search.index')) {
        writes++;
        if (uncertain && writes === 1) throw Error('The HTTP response was lost');
        const value = options.body.value[0]; search = { ...search, owner_id: value.owner_id, tenant_id: value.tenant_id };
        return { status: 200, body: { value: [{ key: documentId, status: true }] } };
      }
      return { status: 200, body: { '@odata.count': 1, value: [structuredClone(search)] } };
    } });
  return { observer, baseline, get writes() { return writes; }, resetVisibleBaseline() { search = structuredClone(baseline.search); },
    mutation: { layer: 'search', kind: 'owner', documentId, revisionId, baseline, value: foreign, deadline: Date.now() + 120000 } };
}

test('a stale baseline read cannot skip restoring an acknowledged submitted Search fixture', async () => {
  const f = fixture(); await f.observer.applyMutation(f.mutation); assert.equal(f.writes, 1);
  f.resetVisibleBaseline();
  await f.observer.restoreMutation(f.mutation); assert.equal(f.writes, 2);
});

test('an uncertain fault write remains unsafe even after a successful baseline restoration write', async () => {
  const f = fixture({ uncertain: true });
  await assert.rejects(f.observer.applyMutation(f.mutation), /response was lost/);
  await assert.rejects(f.observer.restoreMutation(f.mutation), /ordering remains unsafe/);
  assert.equal(f.writes, 2);
});
