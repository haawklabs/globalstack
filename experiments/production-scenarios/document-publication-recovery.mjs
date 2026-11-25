import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Fault injection changes only external worker configuration. It neither writes
// database rows nor publishes the missing Search document on the worker's behalf.
export async function verifyDocumentPublicationRecovery({ originalIndex = 'documents', missingIndex, restartNonce = randomUUID(),
  applyConfiguration, readWorker, uploadSource, readPublicationState, readDeliveryFailure, readRawSearch, healthyControl, readRestartReplay,
  deadline, restorationDeadline, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  observe = () => {} }) {
  assert.match(restartNonce, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  assert.ok(Number.isFinite(deadline) && Number.isFinite(restorationDeadline) && restorationDeadline > deadline);
  assert.ok(missingIndex !== originalIndex && /^[a-z0-9][a-z0-9_-]{1,127}$/.test(missingIndex));
  let operation = 'initial-worker';
  const enter = stage => { operation = stage; observe({ phase: 'operation-started', operation: stage }); };
  const remaining = limit => { const value = limit - now(); assert.ok(value > 0, 'Publication recovery deadline exhausted'); return value; };
  async function worker(index, previous, limit) {
    for (;;) {
      remaining(limit);
      const response = await readWorker({ deadline: limit });
      remaining(limit);
      assert.ok([200, 404, 502, 503].includes(response.status), 'Worker diagnostic access failed');
      const body = response.body;
      if (response.status === 200 && body?.searchIndex === index && (!previous || body.worker?.instanceId !== previous)) {
        assert.match(body.worker?.instanceId ?? '', /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
        assert.ok(Number.isSafeInteger(body.worker.processId) && body.worker.processId > 0);
        assert.ok(Number.isFinite(Date.parse(body.worker.startedAt)));
        observe({ phase: 'effective-worker', searchIndex: index, worker: body.worker }); return body;
      }
      await sleep(Math.min(500, remaining(limit)));
    }
  }
  async function apply(searchIndex, restartNonce, limit) {
    remaining(limit);
    const result = await applyConfiguration({ searchIndex, restartNonce, deadline: limit });
    remaining(limit); assert.equal(result.succeeded, true, 'Worker configuration deployment failed');
  }
  async function pending(upload) {
    let previous;
    for (;;) {
      remaining(deadline);
      const state = await readPublicationState({ upload, deadline });
      remaining(deadline);
      assert.equal(state.complete, true, 'Publication SQL observation incomplete');
      assert.equal(state.documentId, upload.body.documentId, 'Publication state belongs to another source');
      const observation = { scanStatus: state.scanStatus, pendingCount: state.pendingCount,
        deliveredCount: state.deliveredCount, failedDeliveryAttempts: state.failedDeliveryAttempts };
      const signature = JSON.stringify(observation);
      if (signature !== previous) { observe({ phase: 'publication-state', ...observation }); previous = signature; }
      if (state.scanStatus === 'CLEAN' && state.pendingCount === 0 && state.deliveredCount > 0 && state.failedDeliveryAttempts === 0) {
        const visible = await readRawSearch({ documentId: upload.body.documentId,
          revisionId: state.logical?.revisionId, expectedText: 'publicationrecoveryprobe', deadline });
        remaining(deadline);
        if (visible.succeeded && visible.directlyObserved && visible.absent === false
          && visible.documentId === upload.body.documentId && visible.revisionId === state.logical?.revisionId) {
          observe({ phase: 'fault-not-effective', documentId: upload.body.documentId, deliveredCount: state.deliveredCount });
          throw Object.assign(new Error('The exact fault source was published without the required failure evidence'),
            { code: 'GLOBALSTACK_PUBLICATION_FAULT_NOT_EFFECTIVE' });
        }
      }
      if (state.scanStatus === 'CLEAN' && state.pendingCount > 0 && state.failedDeliveryAttempts > 0) {
        assert.equal(state.documentId, upload.body.documentId);
        assert.equal(state.blobVersion, upload.body.etag.replace(/^"|"$/g, ''));
        assert.equal(state.engineEvidence?.individualEngineVerified, true);
        assert.deepEqual(state.engineEvidence.engines.map(engine => engine.engine).sort(), ['clamav', 'yara']);
        assert.ok(state.engineEvidence.engines.every(engine => engine.status === 'clean'));
        assert.equal(state.engineEvidence.blobVersion, state.blobVersion);
        assert.equal(state.engineEvidence.revisionId, state.logical?.revisionId);
        assert.equal(state.logical?.complete, true);
        observe({ phase: 'committed-unpublished', documentId: state.documentId,
          pendingCount: state.pendingCount, failedDeliveryAttempts: state.failedDeliveryAttempts });
        return state;
      }
      await sleep(Math.min(500, remaining(deadline)));
    }
  }
  enter('initial-worker');
  const initial = await worker(originalIndex, undefined, deadline);
  enter('baseline-control');
  const baseline = await healthyControl({ phase: 'before', deadline });
  remaining(deadline);
  assert.equal(baseline.uploadStatus, 202); assert.equal(baseline.scanStatus, 'CLEAN');
  assert.equal(baseline.matchingSearchResults, 1);
  function requireReplayEvidence(value) {
    assert.equal(value?.succeeded, true); assert.equal(value.durable?.directlyObserved, true);
    assert.equal(value.durable.runtimeStatus, 'Completed');
    assert.ok(typeof value.durable.instanceId === 'string' && value.durable.instanceId.length > 0);
    assert.match(value.eventSha256 ?? '', /^[a-f0-9]{64}$/); assert.match(value.sourceSha256 ?? '', /^[a-f0-9]{64}$/);
    assert.match(value.executionReceipt?.invocationId ?? '', /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
    assert.equal(value.after?.complete, true); assert.deepEqual(value.before, value.after);
  }
  let restartBaseline;
  if (readRestartReplay) {
    enter('retained-replay-before-replacement');
    restartBaseline = await readRestartReplay({ phase: 'before', deadline }); remaining(deadline);
    requireReplayEvidence(restartBaseline);
  }
  let changed = false, restored = false, result, failure;
  try {
    changed = true;
    enter('fault-configuration');
    await apply(missingIndex, undefined, deadline);
    enter('faulted-worker');
    const faulted = await worker(missingIndex, initial.worker.instanceId, deadline);
    remaining(deadline);
    enter('faulted-upload');
    const upload = await uploadSource({ deadline });
    assert.equal(upload.status, 202, 'Recovery source upload was not accepted');
    enter('pending-before-replacement');
    const beforeRestart = await pending(upload);
    enter('sdk-failure-receipt');
    const deliveryFailure = await readDeliveryFailure({ documentId: beforeRestart.documentId,
      revisionId: beforeRestart.logical.revisionId, deadline });
    assert.equal(deliveryFailure.directlyObserved, true);
    assert.equal(deliveryFailure.index, missingIndex);
    assert.equal(deliveryFailure.documentId, beforeRestart.documentId);
    assert.equal(deliveryFailure.revisionId, beforeRestart.logical.revisionId);
    assert.equal(deliveryFailure.httpStatus, 404, 'The actual Search SDK failure did not match the injected missing-index fault');
    enter('unpublished-search-absence');
    const absent = await readRawSearch({ documentId: beforeRestart.documentId, absent: true, deadline });
    assert.equal(absent.succeeded, true); assert.equal(absent.directlyObserved, true);
    assert.equal(absent.absent, true); assert.equal(absent.documentId, beforeRestart.documentId);
    enter('replacement-configuration');
    await apply(missingIndex, restartNonce, deadline);
    enter('replacement-worker');
    const restarted = await worker(missingIndex, faulted.worker.instanceId, deadline);
    enter('pending-after-replacement');
    const afterRestart = await pending(upload);
    assert.deepEqual(afterRestart.logical, beforeRestart.logical, 'Worker restart changed committed logical records');
    enter('repair-configuration');
    await apply(originalIndex, undefined, deadline);
    enter('repaired-worker');
    const repaired = await worker(originalIndex, restarted.worker.instanceId, deadline);
    restored = true;
    enter('recovered-search');
    const search = await readRawSearch({ documentId: beforeRestart.documentId,
      revisionId: beforeRestart.logical.revisionId, expectedText: 'publicationrecoveryprobe', deadline });
    assert.equal(search.succeeded, true); assert.equal(search.directlyObserved, true);
    assert.equal(search.absent, false); assert.equal(search.documentId, beforeRestart.documentId);
    assert.equal(search.revisionId, beforeRestart.logical.revisionId);
    enter('delivered-sql-state');
    let recovered;
    for (;;) {
      remaining(deadline); recovered = await readPublicationState({ upload, deadline });
      assert.equal(recovered.complete, true);
      assert.deepEqual(recovered.logical, beforeRestart.logical, 'Recovery replaced committed logical records');
      if (recovered.pendingCount === 0 && recovered.deliveredCount > 0) break;
      await sleep(Math.min(500, remaining(deadline)));
    }
    let restartReplay;
    if (readRestartReplay) {
      enter('retained-replay-after-replacement');
      restartReplay = await readRestartReplay({ phase: 'after', deadline }); remaining(deadline);
      requireReplayEvidence(restartReplay);
      assert.equal(restartReplay.eventSha256, restartBaseline.eventSha256);
      assert.equal(restartReplay.sourceSha256, restartBaseline.sourceSha256);
      assert.equal(restartReplay.durable.instanceId, restartBaseline.durable.instanceId);
      assert.notEqual(restartReplay.executionReceipt?.invocationId, restartBaseline.executionReceipt?.invocationId);
      assert.deepEqual(restartReplay.before, restartBaseline.after, 'Worker replacement changed retained logical state');
      assert.deepEqual(restartReplay.after, restartBaseline.after, 'Post-replacement replay changed retained logical state');
    }
    enter('repaired-control');
    const control = await healthyControl({ phase: 'after', deadline });
    remaining(deadline);
    assert.equal(control.uploadStatus, 202); assert.equal(control.scanStatus, 'CLEAN');
    assert.equal(control.matchingSearchResults, 1);
    result = { succeeded: true, restartScope: 'Configuration-induced application worker replacement, not verification of the ARM restart action',
      originalWorkflowCompletedClaimed: false, initial, faulted, restarted, repaired,
      baseline, beforeRestart, afterRestart, recovered, deliveryFailure, absent, search, control,
      ...(restartReplay ? { restartBaseline, restartReplay, retainedReplayAfterReplacementVerified: true } : {}) };
  } catch (error) { failure = error; observe({ phase: 'operation-failed', operation }); }
  finally {
    if (changed && !restored) {
      try {
        enter('restore-after-failure');
        await apply(originalIndex, undefined, restorationDeadline);
        await worker(originalIndex, undefined, restorationDeadline);
      } catch (error) {
        failure = Object.assign(new AggregateError([failure, error].filter(Boolean), 'Publication probe and configuration restoration failed'),
          { code: 'GLOBALSTACK_PUBLICATION_RESTORATION_FAILED' });
      }
    }
  }
  if (failure) throw failure;
  return { ...result, configurationRestored: true };
}
