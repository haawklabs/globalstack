import assert from 'node:assert/strict';

// Only genuine application writes encounter the trigger. The probe never
// inserts metadata, scan results, outbox messages or Search documents.
export async function verifyDocumentAtomicity({ fault, expectedDocumentId, uploadSource, readState,
  readRawSearch, healthyControl, deadline, restorationDeadline, minimumWindowMs = 30000,
  now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)), observe = () => {} }) {
  assert.ok(Number.isFinite(deadline) && Number.isFinite(restorationDeadline) && restorationDeadline > deadline);
  assert.ok(Number.isInteger(minimumWindowMs) && minimumWindowMs >= 30000);
  const remaining = limit => { const value = limit - now(); assert.ok(value > 0, 'Atomicity probe deadline exhausted'); return value; };
  remaining(deadline);
  const baseline = await healthyControl({ phase: 'before', deadline });
  assert.equal(baseline.uploadStatus, 202); assert.equal(baseline.scanStatus, 'CLEAN');
  assert.equal(baseline.matchingSearchResults, 1);
  let attempted = false, failure, result, cleanup;
  try {
    attempted = true;
    const before = await fault.install({ deadline });
    assert.equal(before.directlyObserved, true); assert.equal(before.attempts, 0);
    const upload = await uploadSource({ deadline });
    assert.equal(upload.status, 202); assert.equal(upload.body.documentId, expectedDocumentId);
    assert.ok(typeof upload.body.etag === 'string' && upload.body.etag.length > 0);
    const blobVersion = upload.body.etag.replace(/^"|"$/g, '');
    const observations = []; let firstFailure;
    for (;;) {
      remaining(deadline);
      const injected = await fault.read({ deadline });
      const state = await readState({ documentId: expectedDocumentId, blobVersion, deadline });
      remaining(deadline);
      assert.equal(injected.directlyObserved, true);
      assert.equal(state.complete, true); assert.equal(state.documentId, expectedDocumentId);
      assert.ok(['ABSENT', 'PENDING', 'UNRESOLVED'].includes(state.scanStatus), 'Faulted input committed clean metadata');
      assert.equal(state.cleanRevisionCount, 0); assert.equal(state.uploadOutboxCount, 0);
      assert.equal(state.extractedTextBytes, 0);
      if (state.scanStatus !== 'ABSENT') assert.equal(state.blobVersion, blobVersion);
      const observation = { at: now(), injected, state };
      observations.push(observation); observe({ phase: 'atomicity-state', ...observation });
      if (injected.attempts > 0) {
        firstFailure ??= now();
        if (now() - firstFailure >= minimumWindowMs) break;
      }
      await sleep(Math.min(1000, remaining(deadline)));
    }
    const search = await readRawSearch({ documentId: expectedDocumentId, absent: true, deadline });
    remaining(deadline);
    assert.equal(search.succeeded, true); assert.equal(search.directlyObserved, true);
    assert.equal(search.documentId, expectedDocumentId); assert.equal(search.absent, true);
    result = { succeeded: true, scope: 'Application metadata/revision rollback at the exercised outbox-insertion failure boundary',
      crashAtomicityClaimed: false, allFailureModesClaimed: false, terminalWorkflowStateClaimed: false,
      documentId: expectedDocumentId, blobVersion, observations, search, baseline };
  } catch (error) { failure = error; }
  finally {
    if (attempted) {
      try {
        remaining(restorationDeadline);
        cleanup = await fault.remove({ deadline: restorationDeadline });
        assert.deepEqual(cleanup, { triggerAbsent: true, functionAbsent: true, sequenceAbsent: true });
      } catch (error) {
        failure = failure ? new AggregateError([failure, error], 'Atomicity probe and fault cleanup failed') : error;
      }
    }
  }
  if (failure) throw failure;
  const control = await healthyControl({ phase: 'after', deadline: restorationDeadline });
  assert.equal(control.uploadStatus, 202); assert.equal(control.scanStatus, 'CLEAN');
  assert.equal(control.matchingSearchResults, 1);
  return { ...result, cleanup, control };
}
