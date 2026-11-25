import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// These are controlled metadata fixtures under a real authenticated caller.
// They do not test acceptance of tokens issued by a different tenant.
export async function verifyDocumentAuthorizationIsolation({ documentId, revisionId, query, principal,
  request, readState, applyMutation, restoreMutation, deadline, foreignOwner = randomUUID(), foreignTenant = randomUUID(), now = Date.now,
  sleep = ms => new Promise(done => setTimeout(done, ms)), observe = async () => {} }) {
  assert.match(documentId, uuid); assert.match(revisionId, /^[a-f0-9]{64}$/);
  assert.match(principal.tenant, uuid); assert.match(principal.subject, uuid);
  assert.ok(Array.isArray(principal.groups) && principal.groups.every(value => uuid.test(value)));
  assert.ok(typeof query === 'string' && query.length > 0);
  let restoring = false;
  const workDeadline = deadline - 30000;
  const events = [];
  assert.match(foreignOwner, uuid); assert.match(foreignTenant, uuid);
  assert.notEqual(foreignOwner, principal.subject); assert.notEqual(foreignTenant, principal.tenant);
  const remaining = () => { const left = (restoring ? deadline : workDeadline) - now(); assert.ok(left > 0, 'Authorization isolation deadline exhausted'); return left; };
  const capture = async (phase, value) => { remaining(); const event = { phase, at: new Date(now()).toISOString(), value };
    events.push(event); await observe(event); remaining(); };
  const call = async path => { const response = await request(path, { method: 'GET', deadline: restoring ? deadline : workDeadline, timeoutMs: Math.min(10000, remaining()) }); remaining(); return response; };
  const state = async () => {
    const value = await readState({ documentId, deadline: restoring ? deadline : workDeadline }); remaining();
    assert.equal(value.directlyObserved, true);
    assert.equal(value.documentId, documentId); assert.equal(value.revisionId, revisionId);
    assert.equal(value.scanStatus, 'CLEAN'); assert.equal(value.undeliveredOutbox, 0);
    assert.equal(value.search.document_id, documentId); assert.equal(value.search.revision_id, revisionId);
    assert.equal(value.search.scan_status, 'CLEAN');
    return value;
  };
  const baseline = await state();
  assert.equal(baseline.sql.tenantId, principal.tenant); assert.equal(baseline.sql.ownerId, principal.subject);
  assert.deepEqual(baseline.sql.readGroups, []);
  assert.equal(baseline.search.tenant_id, principal.tenant); assert.equal(baseline.search.owner_id, principal.subject);
  assert.deepEqual(baseline.search.read_groups, []);
  const queryPath = `/search?q=${encodeURIComponent(query)}`;
  const checkPublic = async ({ visible, directVisible }) => {
    const direct = await call(`/documents/${documentId}`);
    assert.equal(direct.status, directVisible ? 200 : 404, 'Direct access must be an application decision, not an authentication or backend failure');
    if (directVisible) { assert.equal(direct.body?.documentId, documentId); assert.equal(direct.body?.revision_id, revisionId); }
    else assert.equal(direct.body?.error, 'document_not_found');
    const searched = await call(queryPath);
    assert.equal(searched.status, 200, 'A failed search request cannot prove isolation');
    assert.ok(Array.isArray(searched.body?.results));
    const hits = searched.body.results.filter(item => item.documentId === documentId);
    if (visible) { assert.equal(hits.length, 1); assert.equal(hits[0].revisionId, revisionId); }
    else assert.equal(hits.length, 0);
    return { directStatus: direct.status, queryStatus: searched.status, matchingResults: hits.length };
  };
  const positive = async phase => {
    const limit = Math.min(deadline, now() + 30000);
    for (;;) {
      const current = await state();
      assert.deepEqual(current.sql, baseline.sql); assert.deepEqual(current.search, baseline.search);
      try { await capture(phase, await checkPublic({ visible: true, directVisible: true })); return; }
      catch (error) { assert.ok(now() < limit, error.message); await sleep(Math.min(500, remaining())); }
    }
  };
  await positive('positive-baseline');
  for (const layer of ['sql', 'search']) for (const kind of ['owner', 'tenant']) {
    const mutation = { layer, kind, documentId, revisionId, baseline,
      value: kind === 'owner' ? foreignOwner : foreignTenant, deadline: workDeadline };
    const expected = structuredClone(baseline);
    if (layer === 'sql') expected.sql[kind === 'owner' ? 'ownerId' : 'tenantId'] = mutation.value;
    else expected.search[kind === 'owner' ? 'owner_id' : 'tenant_id'] = mutation.value;
    let restorationConfirmed = false;
    try {
      await applyMutation(mutation); remaining();
      const limit = Math.min(deadline, now() + 30000);
      for (;;) {
        const before = await state();
        assert.deepEqual(before.sql, expected.sql); assert.deepEqual(before.search, expected.search);
        let observed;
        try { observed = await checkPublic({ visible: false, directVisible: layer === 'search' }); }
        catch (error) { assert.ok(now() < limit, error.message); await sleep(Math.min(500, remaining())); continue; }
        const after = await state();
        assert.deepEqual(after.sql, expected.sql); assert.deepEqual(after.search, expected.search);
        await capture(`${layer}-${kind}-denied`, { ...observed, documentStillPresent: true,
          unchangedOtherLayer: true, metadataBefore: before, metadataAfter: after });
        break;
      }
    } finally {
      restoring = true;
      try {
        await restoreMutation({ ...mutation, deadline }); remaining();
        await positive(`${layer}-${kind}-restored`);
        restorationConfirmed = true;
      } catch (error) {
        error.code = 'GLOBALSTACK_AUTHORIZATION_RESTORATION_FAILED';
        throw error;
      } finally { restoring = false; }
    }
    assert.equal(restorationConfirmed, true);
  }
  return { succeeded: true, documentId, revisionId, foreignOwner, foreignTenant, events,
    scope: 'Application authorization against controlled SQL and Search ownership/tenant fixtures under the existing authenticated caller. No foreign-tenant token acceptance claim.' };
}
