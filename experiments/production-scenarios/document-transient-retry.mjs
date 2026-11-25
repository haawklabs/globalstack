import assert from 'node:assert/strict';
import { summarizeDocumentDurableHistory } from './document-durable-history.mjs';

// Use activity scheduling times, not compressed TimerFired timestamps, to measure
// retry spacing. This is server-history evidence, not a timing-parity guarantee.
export function verifyDocumentRetryHistory({ instance, expected, maxAttempts = 3, retryIntervalMs = 2000, toleranceMs = 100 }) {
  assert.ok(Number.isSafeInteger(maxAttempts) && maxAttempts >= 2);
  assert.ok(Number.isSafeInteger(retryIntervalMs) && retryIntervalMs > 0);
  assert.ok(Number.isSafeInteger(toleranceMs) && toleranceMs >= 0 && toleranceMs < retryIntervalMs);
  const summary = summarizeDocumentDurableHistory(instance, expected);
  assert.equal(instance.runtimeStatus, 'Completed');
  const attempts = summary.events.filter(event => event.FunctionName === 'scanAndStore'
    && ['TaskFailed', 'TaskCompleted'].includes(event.EventType));
  assert.ok(attempts.length >= 2 && attempts.length <= maxAttempts);
  assert.equal(attempts.at(-1).EventType, 'TaskCompleted');
  assert.ok(attempts.slice(0, -1).every(event => event.EventType === 'TaskFailed'));
  const retrySpacing = attempts.slice(1).map((event, index) => {
    const failedAt = Date.parse(attempts[index].Timestamp), scheduledAt = Date.parse(event.ScheduledTime);
    assert.ok(Number.isFinite(failedAt) && Number.isFinite(scheduledAt));
    const elapsedMs = scheduledAt - failedAt;
    // The host sends the retry timer as a queue message whose visibility delay is truncated to whole seconds,
    // so a 2000 ms interval can be requested as 1 s. The bound allows for that one-second wire granularity.
    assert.ok(elapsedMs >= retryIntervalMs - 1000 - toleranceMs, 'Activity retry started before its configured interval');
    return { failedAt: attempts[index].Timestamp, nextActivityScheduledAt: event.ScheduledTime, elapsedMs };
  });
  return { directlyObserved: true, succeeded: true, history: summary, attemptCount: attempts.length,
    failedAttemptCount: attempts.length - 1, maxAttempts, retryIntervalMs, timestampToleranceMs: toleranceMs, retrySpacing,
    minimumSpacingMs: retryIntervalMs - 1000 - toleranceMs,
    scope: 'Successful recovery within the attempt cap, with each retry scheduled no earlier than the configured interval less one second of queue visibility truncation; no cross-environment timing parity claim' };
}

export async function verifyDocumentTransientRetry({ controlEngine, uploadSource, readEventReceipt, readInstance,
  readRecovered, retainPrivate, deadline, restorationDeadline, now = Date.now,
  sleep = ms => new Promise(done => setTimeout(done, ms)), observe = () => {} }) {
  assert.ok(Number.isFinite(deadline) && Number.isFinite(restorationDeadline) && restorationDeadline > deadline);
  const remaining = limit => { const left = limit - now(); assert.ok(left > 0, 'Transient retry probe deadline exhausted'); return left; };
  const initial = await controlEngine({ action: 'inspect', deadline }); remaining(deadline);
  assert.equal(initial.socketReady, true); assert.ok(!['T', 't', 'Z'].includes(initial.state));
  let changed = false, restored = false, failure, result;
  try {
    changed = true;
    const paused = await controlEngine({ action: 'pause', expected: initial, deadline }); remaining(deadline);
    assert.equal(paused.pid, initial.pid); assert.equal(paused.startTicks, initial.startTicks);
    assert.equal(paused.socketReady, false); assert.ok(['T', 't'].includes(paused.state));
    const source = await uploadSource({ deadline }); remaining(deadline); assert.equal(source.status, 202);
    const receipt = await readEventReceipt({ ...source, deadline }); remaining(deadline);
    assert.equal(receipt.directlyObserved, true); assert.equal(receipt.documentId, source.documentId);
    assert.equal(receipt.blobVersion, source.etag.replace(/^"|"$/g, ''));
    const expected = { processingId: receipt.processingId, uploadKey: source.uploadKey, blobVersion: receipt.blobVersion };
    let firstFailure;
    for (;;) {
      const instance = await readInstance({ ...expected, deadline }); remaining(deadline);
      const summary = summarizeDocumentDurableHistory(instance, expected);
      const failures = summary.events.filter(event => event.EventType === 'TaskFailed' && event.FunctionName === 'scanAndStore');
      if (failures.length) {
        assert.ok(failures.length < 3, 'Transient dependency did not recover before the final attempt');
        assert.ok(['Pending', 'Running'].includes(instance.runtimeStatus));
        await retainPrivate({ phase: 'observed-transient-failure', observedAt: new Date(now()).toISOString(), body: instance });
        firstFailure = summary; break;
      }
      assert.ok(['Pending', 'Running'].includes(instance.runtimeStatus));
      await sleep(Math.min(250, remaining(deadline)));
    }
    observe({ phase: 'actual-failed-activity-observed', attemptCount: firstFailure.events.filter(event => event.EventType === 'TaskFailed').length });
    const resumed = await controlEngine({ action: 'resume', expected: initial, deadline }); remaining(deadline);
    assert.equal(resumed.pid, initial.pid); assert.equal(resumed.startTicks, initial.startTicks);
    assert.equal(resumed.socketReady, true); restored = true;
    let instance;
    for (;;) {
      instance = await readInstance({ ...expected, deadline }); remaining(deadline);
      if (instance.runtimeStatus === 'Completed') break;
      assert.ok(['Pending', 'Running'].includes(instance.runtimeStatus), 'Transient source did not complete');
      await sleep(Math.min(500, remaining(deadline)));
    }
    await retainPrivate({ phase: 'recovered-transient-instance', observedAt: new Date(now()).toISOString(), body: instance });
    const retry = verifyDocumentRetryHistory({ instance, expected });
    const recovered = await readRecovered({ ...source, blobVersion: receipt.blobVersion, deadline }); remaining(deadline);
    assert.equal(recovered.sql.complete, true); assert.equal(recovered.logical.complete, true);
    assert.equal(recovered.sql.scanStatus, 'CLEAN'); assert.equal(recovered.sql.cleanRevisionCount, 1);
    assert.equal(recovered.sql.documentId, source.documentId); assert.equal(recovered.sql.blobVersion, receipt.blobVersion);
    assert.equal(recovered.logical.documentCount, 1); assert.equal(recovered.logical.blobVersion, receipt.blobVersion);
    assert.equal(recovered.engines.individualEngineVerified, true);
    assert.equal(recovered.engines.revisionId, recovered.logical.revisionId);
    assert.equal(recovered.engines.blobVersion, receipt.blobVersion);
    assert.deepEqual(recovered.engines.engines.map(engine => [engine.engine, engine.status]).sort(), [['clamav', 'clean'], ['yara', 'clean']]);
    assert.equal(recovered.search.succeeded, true); assert.equal(recovered.search.directlyObserved, true);
    assert.equal(recovered.search.absent, false); assert.equal(recovered.search.documentId, source.documentId);
    assert.equal(recovered.search.revisionId, recovered.logical.revisionId);
    result = { succeeded: true, directlyObserved: true, initial, paused, resumed, source, receipt, firstFailure, retry, recovered,
      engineRestored: true, scope: 'Actual scanner pause followed by observed failure, repair and automatic recovery of the same Durable instance; no restart or event replay' };
  } catch (error) { failure = error; }
  finally {
    if (changed && !restored) {
      try {
        const resumed = await controlEngine({ action: 'resume', expected: initial, deadline: restorationDeadline });
        assert.equal(resumed.socketReady, true); restored = true;
      } catch (error) {
        failure = Object.assign(new AggregateError([failure, error].filter(Boolean), 'Transient retry and scanner restoration failed'),
          { code: 'GLOBALSTACK_SCANNER_RESTORATION_FAILED' });
      }
    }
  }
  if (failure) throw failure;
  return result;
}
