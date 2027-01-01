import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const contributor = '8ebe5a00-799e-43f5-93ac-243d3dce84a7';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function roleAttemptOptions(env) {
  const attempt = env.LOCAL_DOCUMENT_ROLE_REQUIRED_ATTEMPT;
  return attempt === undefined ? {} : { requiredAttemptIndex: Number(attempt) };
}

// Assignment state does not prove effective authorization. The fault requires
// an actual worker SDK403 and recovery of that same unpublished document.
export async function verifyDocumentBrokenRole({ expected, assignmentRequest, readAssignmentInventory,
  inventorySource, healthyControl, uploadSource, readPublicationState, readDeliveryFailure, readRawSearch,
  deadline, restorationDeadline, maxAttempts = 16, requiredAttemptIndex, propagationDelayMs = 30000,
  now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)), observe = () => {} }) {
  assert.ok(Number.isFinite(deadline) && Number.isFinite(restorationDeadline) && restorationDeadline > deadline);
  assert.ok(Number.isInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts <= 16);
  assert.ok(requiredAttemptIndex === undefined || Number.isInteger(requiredAttemptIndex) && requiredAttemptIndex >= 0 && requiredAttemptIndex < maxAttempts);
  assert.ok(Number.isInteger(propagationDelayMs) && propagationDelayMs >= 0 && propagationDelayMs <= 30000);
  assert.ok(['documented-principalId-API', 'authoritative-native-store'].includes(inventorySource));
  assert.match(expected.principalId, uuid);
  assert.ok(expected.id.toLowerCase().startsWith(`${expected.scope}/providers/Microsoft.Authorization/roleAssignments/`.toLowerCase()));
  assert.match(expected.id.split('/').at(-1), uuid);
  assert.ok(expected.roleDefinitionId.toLowerCase().endsWith(`/providers/microsoft.authorization/roledefinitions/${contributor}`));
  const remaining = limit => { const value = limit - now(); assert.ok(value > 0, 'Role fault probe deadline exhausted'); return value; };
  const request = async (method, body, limit) => {
    remaining(limit); const response = await assignmentRequest({ method, body, deadline: limit }); remaining(limit); return response;
  };
  const matchesAssignment = response => {
    assert.equal(response.status, 200); const value = response.body;
    assert.equal(value?.id?.toLowerCase(), expected.id.toLowerCase());
    for (const field of ['principalId', 'roleDefinitionId', 'scope']) assert.equal(value.properties?.[field]?.toLowerCase(), expected[field].toLowerCase());
    assert.equal(value.properties.principalType, 'ServicePrincipal');
    assert.equal(value.properties.description, expected.description);
    assert.ok(value.properties.condition === null || value.properties.condition === undefined, 'Conditional role mutation is outside this probe');
    return value;
  };
  const original = matchesAssignment(await request('GET', undefined, deadline));
  const writable = { properties: Object.fromEntries(['principalId', 'roleDefinitionId', 'principalType', 'description']
    .map(key => [key, original.properties[key]])) };
  const inventory = await readAssignmentInventory({ deadline }); remaining(deadline);
  assert.equal(inventory.status, 200); assert.ok(Array.isArray(inventory.body?.value) && !inventory.body.nextLink, 'Role inventory is incomplete');
  const applicable = inventory.body.value.filter(role => role.properties?.principalId?.toLowerCase() === expected.principalId.toLowerCase());
  assert.equal(applicable.length, 1, 'Another applicable worker assignment could grant equivalent access');
  assert.equal(applicable[0].id?.toLowerCase(), expected.id.toLowerCase());
  matchesAssignment({ status: 200, body: applicable[0] });
  const healthy = async (phase, limit) => {
    remaining(limit); const control = await healthyControl({ phase, deadline: limit }); remaining(limit);
    assert.equal(control.uploadStatus, 202); assert.equal(control.scanStatus, 'CLEAN'); assert.equal(control.matchingSearchResults, 1); return control;
  };
  const baseline = await healthy('before', deadline), attempts = [];
  let changed = false, restored = false, qualified, failure, recovery, control;
  try {
    changed = true;
    const removed = await request('DELETE', undefined, deadline); assert.ok([200, 202, 204, 404].includes(removed.status));
    for (;;) {
      const current = await request('GET', undefined, deadline);
      if (current.status === 404) break;
      matchesAssignment(current); await sleep(Math.min(1000, remaining(deadline)));
    }
    observe({ phase: 'assignment-absent', inventorySource });
    for (let index = 0; index < maxAttempts && !qualified; index++) {
      remaining(deadline); observe({ phase: 'source-upload-started', index });
      const source = await uploadSource({ index, deadline }); remaining(deadline);
      assert.equal(source.status, 202); assert.match(source.body?.documentId ?? '', uuid);
      assert.match(source.body?.sha256 ?? '', /^[a-f0-9]{64}$/);
      assert.ok(typeof source.body.etag === 'string' && source.body.etag.length > 0 && source.body.etag.length <= 512);
      assert.ok(typeof source.expectedText === 'string' && source.expectedText.length > 0 && Buffer.byteLength(source.expectedText) <= 4096);
      assert.equal(source.body.sha256, createHash('sha256').update(source.expectedText).digest('hex'));
      const attempt = { index, source }; attempts.push(attempt);
      observe({ phase: 'source-upload-accepted', index, documentId: source.body.documentId,
        sha256: source.body.sha256, etag: source.body.etag });
      let previousState;
      for (;;) {
        remaining(deadline); const state = await readPublicationState({ upload: source, deadline }); remaining(deadline);
        assert.equal(state.complete, true); assert.equal(state.documentId, source.body.documentId);
        const selected = { scanStatus: state.scanStatus, pendingCount: state.pendingCount,
          deliveredCount: state.deliveredCount, failedDeliveryAttempts: state.failedDeliveryAttempts };
        const signature = JSON.stringify(selected);
        if (signature !== previousState) { observe({ phase: 'source-publication-state', index, documentId: state.documentId, ...selected }); previousState = signature; }
        if (state.scanStatus === 'CLEAN' && (state.deliveredCount > 0 || state.failedDeliveryAttempts > 0 && state.pendingCount > 0)) {
          assert.equal(state.blobVersion, source.body.etag.replace(/^"|"$/g, ''));
          assert.equal(state.logical?.complete, true); assert.equal(state.engineEvidence?.individualEngineVerified, true);
          assert.deepEqual(state.engineEvidence.engines.map(engine => engine.engine).sort(), ['clamav', 'yara']);
          assert.ok(state.engineEvidence.engines.every(engine => engine.status === 'clean'));
          assert.equal(state.engineEvidence.revisionId, state.logical.revisionId);
          assert.equal(state.engineEvidence.blobVersion, state.blobVersion); attempt.state = state;
          if (state.pendingCount === 0 && state.deliveredCount > 0) {
            attempt.outcome = 'published-before-observed-denial';
            observe({ phase: attempt.outcome, index, documentId: state.documentId }); break;
          }
          const denied = await readDeliveryFailure({ documentId: state.documentId, revisionId: state.logical.revisionId, deadline });
          remaining(deadline);
          if (denied.available === false) {
            observe({ phase: 'awaiting-actual-delivery-failure', index, documentId: state.documentId });
            await sleep(Math.min(1000, remaining(deadline))); continue;
          }
          attempt.deliveryFailures ??= [];
          for (const receipt of denied.receipts ?? [denied]) {
            const previous = attempt.deliveryFailures.find(value => receipt.attemptId
              ? value.attemptId === receipt.attemptId : JSON.stringify(value) === JSON.stringify(receipt));
            if (previous) assert.deepEqual(previous, receipt, 'Immutable failure receipt changed');
            else attempt.deliveryFailures.push(receipt);
          }
          attempt.denied = denied;
          observe({ phase: 'actual-delivery-failure', index, documentId: denied.documentId,
            revisionId: denied.revisionId, httpStatus: denied.httpStatus, serviceCode: denied.code });
          assert.equal(denied.directlyObserved, true);
          assert.equal(denied.index, 'documents'); assert.equal(denied.documentId, state.documentId); assert.equal(denied.revisionId, state.logical.revisionId);
          // A retained transport failure cannot establish whether authorization has propagated.
          if (denied.httpStatus == null) {
            attempt.outcome = 'delivery-failure-without-authorization-status';
            observe({ phase: attempt.outcome, index, documentId: state.documentId });
            await sleep(Math.min(1000, remaining(deadline))); continue;
          }
          assert.equal(denied.httpStatus, 403);
          const search = await readRawSearch({ documentId: state.documentId, absent: true, deadline }); remaining(deadline);
          assert.equal(search.succeeded, true); assert.equal(search.directlyObserved, true);
          assert.equal(search.documentId, state.documentId); assert.equal(search.absent, true);
          attempt.outcome = 'worker-search-write-denied'; attempt.search = search;
          if (requiredAttemptIndex === undefined || index === requiredAttemptIndex) qualified = attempt;
          observe({ phase: attempt.outcome, index, documentId: state.documentId, httpStatus: denied.httpStatus }); break;
        }
        await sleep(Math.min(1000, remaining(deadline)));
      }
      if (!qualified && index + 1 < maxAttempts) await sleep(Math.min(propagationDelayMs, remaining(deadline)));
    }
    assert.ok(qualified, 'No effective worker Search denial was observed within the bounded attempts');
  } catch (error) { failure = error; }
  finally {
    if (changed) {
      try {
        const response = await request('PUT', writable, restorationDeadline); assert.ok([200, 201].includes(response.status));
        matchesAssignment(await request('GET', undefined, restorationDeadline));
        observe({ phase: 'assignment-restored' });
        recovery = [];
        for (const attempt of attempts) {
          for (;;) {
            remaining(restorationDeadline);
            const state = await readPublicationState({ upload: attempt.source, deadline: restorationDeadline }); remaining(restorationDeadline);
            assert.equal(state.complete, true); assert.equal(state.documentId, attempt.source.body.documentId);
            if (state.scanStatus === 'CLEAN' && state.pendingCount === 0 && state.deliveredCount > 0) {
              assert.equal(state.blobVersion, attempt.source.body.etag.replace(/^"|"$/g, ''));
              if (attempt.state?.logical) assert.deepEqual(state.logical, attempt.state.logical, 'Role repair changed committed logical state');
              const search = await readRawSearch({ documentId: state.documentId, revisionId: state.logical.revisionId,
                expectedText: attempt.source.expectedText, deadline: restorationDeadline }); remaining(restorationDeadline);
              assert.equal(search.succeeded, true); assert.equal(search.directlyObserved, true); assert.equal(search.absent, false);
              assert.equal(search.documentId, state.documentId); assert.equal(search.revisionId, state.logical.revisionId);
              recovery.push({ index: attempt.index, state, search });
              observe({ phase: 'source-publication-recovered', index: attempt.index,
                documentId: state.documentId, revisionId: state.logical.revisionId }); break;
            }
            await sleep(Math.min(1000, remaining(restorationDeadline)));
          }
        }
        control = await healthy('after', restorationDeadline); restored = true;
      } catch (error) {
        failure = Object.assign(new AggregateError([failure, error].filter(Boolean), 'Required role restoration or its data-plane recovery remains unverified'),
          { code: 'GLOBALSTACK_ROLE_RESTORATION_FAILED' });
      }
    }
  }
  if (failure) throw failure;
  return { succeeded: true, directlyObserved: true, inventorySource, baseline, originalAssignment: { id: original.id, ...writable },
    attempts, qualifiedIndex: qualified.index, recovery, control, roleRestored: restored,
    scope: 'one exact worker Search Index Data Contributor grant; actual SDK403 and recovery of every probe document' };
}
