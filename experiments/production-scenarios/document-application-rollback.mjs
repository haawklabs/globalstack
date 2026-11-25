import { transientWorkerObservation } from './document-worker-diagnostic-readiness.mjs';
import assert from 'node:assert/strict';

// Change only the immutable application image. Independent state reads and a
// genuine captured-event replay distinguish rollback from redeployment alone.
export async function verifyDocumentApplicationRollback({ originalImage, badImage, originalDockerImageId, readWorker, applyImage,
  readBadRevision, readRetainedState, replayRetainedEvent, healthyControl, deadline, restorationDeadline,
  now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)), observe = () => {} }) {
  assert.ok(Number.isFinite(deadline) && Number.isFinite(restorationDeadline) && restorationDeadline > deadline);
  for (const image of [originalImage, badImage]) assert.match(image, /^[a-z0-9.-]+\/[-a-z0-9/]+@sha256:[a-f0-9]{64}$/);
  assert.notEqual(originalImage, badImage); assert.match(originalDockerImageId, /^sha256:[a-f0-9]{64}$/);
  const remaining = limit => { assert.ok(now() < limit, 'Application rollback deadline exhausted'); return limit - now(); };
  const readyWorker = async (previous, limit) => {
    for (;;) {
      remaining(limit); let response;
      try { response = await readWorker({ deadline: limit }); }
      catch (error) {
        if (!transientWorkerObservation(error)) throw error;
        observe({ phase: 'worker-observation-retry', at: now(), code: error.code ?? error.cause?.code ?? error.name });
        await sleep(Math.min(500, remaining(limit))); continue;
      }
      remaining(limit);
      assert.ok([200, 404, 500, 502, 503].includes(response.status));
      if (response.status === 200 && response.body?.worker?.instanceId && response.body.worker.instanceId !== previous) {
        assert.equal(response.imageReference, originalImage, 'Original immutable image is not effective');
        assert.equal(response.body.searchIndex, 'documents');
        assert.equal(response.runtimeImage?.directlyObserved, true, 'Actual restored worker image must be observed');
        assert.equal(response.runtimeImage.dockerImageId, originalDockerImageId);
        if (previous) assert.equal(response.runtimeImage.badWorkerRetired, true);
        return { ...response.body.worker, runtimeImage: response.runtimeImage };
      }
      await sleep(Math.min(500, remaining(limit)));
    }
  };
  const healthy = async (phase, limit) => {
    const result = await healthyControl({ phase, deadline: limit }); remaining(limit);
    assert.equal(result.uploadStatus, 202); assert.equal(result.scanStatus, 'CLEAN'); assert.equal(result.matchingSearchResults, 1);
    return result;
  };
  const initial = await readyWorker(undefined, deadline), baseline = await healthy('before', deadline);
  const before = await readRetainedState({ deadline }); remaining(deadline);
  assert.equal(before.succeeded, true); assert.equal(before.sql?.complete, true); assert.equal(before.search?.directlyObserved, true);
  assert.equal(before.search.absent, false); assert.equal(before.documentId, before.search.documentId);
  const replayBefore = await replayRetainedEvent({ deadline }); remaining(deadline);
  assert.equal(replayBefore.succeeded, true); assert.deepEqual(replayBefore.before, replayBefore.after);
  assert.equal(replayBefore.before?.complete, true); assert.equal(replayBefore.durable?.runtimeStatus, 'Completed');
  assert.equal(replayBefore.durable?.directlyObserved, true);
  for (const key of ['eventSha256', 'sourceSha256']) assert.match(replayBefore[key], /^[a-f0-9]{64}$/);
  assert.match(replayBefore.durable.instanceId, /^[a-f0-9]{64}$/);
  const invocationPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  assert.match(replayBefore.executionReceipt?.invocationId, invocationPattern);
  let changed = false, restored = false, failure, result;
  const restore = async () => {
    const applied = await applyImage({ imageReference: originalImage, restoring: true, deadline: restorationDeadline });
    remaining(restorationDeadline); assert.equal(applied.succeeded, true);
    const worker = await readyWorker(initial.instanceId, restorationDeadline);
    restored = true; return { applied, worker };
  };
  try {
    changed = true;
    const badApply = await applyImage({ imageReference: badImage, restoring: false, deadline }); remaining(deadline);
    assert.equal(badApply.succeeded, true, 'Bad image configuration was not applied');
    const bad = await readBadRevision({ deadline, previousWorker: initial }); remaining(deadline);
    assert.equal(bad.directlyObserved, true); assert.equal(bad.imageReference, badImage);
    assert.equal(bad.previousWorkerRetired, true);
    assert.equal(bad.startupMarker, 'GLOBALSTACK_BAD_REVISION_STARTED=functions-entrypoint-v1');
    assert.match(bad.logSha256, /^[a-f0-9]{64}$/);
    assert.ok([404, 500, 502, 503].includes(bad.functionStatus), 'Bad application still serves its worker function');
    const during = await readRetainedState({ deadline }); remaining(deadline);
    assert.deepEqual(during, before, 'Application failure changed retained SQL or Search state');
    observe({ phase: 'bad-application-observed', bad, retainedState: during });
    const restoration = await restore();
    const after = await readRetainedState({ deadline: restorationDeadline }); remaining(restorationDeadline);
    assert.deepEqual(after, before, 'Rollback changed retained SQL or Search state');
    const replay = await replayRetainedEvent({ deadline: restorationDeadline }); remaining(restorationDeadline);
    assert.equal(replay.succeeded, true); assert.equal(replay.durable?.runtimeStatus, 'Completed');
    assert.equal(replay.durable?.directlyObserved, true);
    assert.equal(replay.durable.instanceId, replayBefore.durable.instanceId);
    for (const key of ['eventSha256', 'sourceSha256']) assert.equal(replay[key], replayBefore[key]);
    assert.match(replay.executionReceipt?.invocationId, invocationPattern);
    assert.notEqual(replay.executionReceipt.invocationId, replayBefore.executionReceipt.invocationId);
    assert.deepEqual(replay.before, replayBefore.before); assert.deepEqual(replay.after, replayBefore.after);
    const control = await healthy('after', restorationDeadline);
    result = { succeeded: true, originalImage, badImage, initial, baseline, before, badApply, bad, during,
      restoration, after, replayBefore, replay, control, originalConfigurationRestored: true,
      scope: 'Actual immutable application image failure and rollback, with independent retained state and genuine-event replay' };
  } catch (error) { failure = error; }
  finally {
    if (changed && !restored) {
      try { await restore(); }
      catch (error) { failure = Object.assign(new AggregateError([failure, error].filter(Boolean), 'Application rollback restoration failed'),
        { code: 'GLOBALSTACK_APPLICATION_ROLLBACK_RESTORATION_FAILED' }); }
    }
  }
  if (failure) throw failure;
  return result;
}
