import assert from 'node:assert/strict';

// Pause the actual ClamAV daemon, not an application test flag or a synthetic
// scanner response. Resume is mandatory even after an uncertain pause result.
export async function verifyDocumentScannerUnavailable({ controlEngine, healthyControl, uploadSource,
  readMetadata, readFailureState, readRawSearch, readEventReceipt, readTerminalFailure, deadline, restorationDeadline,
  windowMs = 30000, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)), observe = () => {} }) {
  assert.ok(Number.isFinite(deadline) && Number.isFinite(restorationDeadline) && restorationDeadline > deadline);
  assert.ok(Number.isInteger(windowMs) && windowMs >= 30000);
  const remaining = limit => { const left = limit - now(); assert.ok(left > 0, 'Scanner outage probe deadline exhausted'); return left; };
  const healthy = async (phase, limit) => {
    remaining(limit); const result = await healthyControl({ phase, deadline: limit }); remaining(limit);
    assert.equal(result.uploadStatus, 202); assert.equal(result.scanStatus, 'CLEAN'); assert.equal(result.matchingSearchResults, 1);
    return result;
  };
  const baseline = await healthy('before', deadline), initial = await controlEngine({ action: 'inspect', deadline });
  remaining(deadline); assert.equal(initial.socketReady, true); assert.ok(!['T', 't', 'Z'].includes(initial.state));
  let changed = false, restored = false, failure, result;
  try {
    changed = true;
    const paused = await controlEngine({ action: 'pause', expected: initial, deadline }); remaining(deadline);
    assert.equal(paused.pid, initial.pid); assert.equal(paused.startTicks, initial.startTicks);
    assert.ok(['T', 't'].includes(paused.state)); assert.equal(paused.socketReady, false);
    observe({ phase: 'actual-clamav-paused', state: paused });
    const source = await uploadSource({ deadline }); remaining(deadline); assert.equal(source.status, 202);
    const receipt = await readEventReceipt({ ...source, deadline }); remaining(deadline); assert.equal(receipt.directlyObserved, true);
    assert.equal(receipt.documentId, source.documentId); assert.equal(receipt.blobVersion, source.etag.replace(/^"|"$/g, ''));
    const observations = []; let unresolvedAt;
    for (;;) {
      remaining(deadline); const metadata = await readMetadata({ ...source, deadline }); remaining(deadline);
      assert.equal(metadata.status, 200); assert.equal(metadata.body?.documentId, source.documentId);
      assert.ok(['PENDING', 'UNRESOLVED'].includes(metadata.body.scan_status), 'Unavailable engine produced a resolved document');
      const state = { at: now(), scanStatus: metadata.body.scan_status, blobVersion: metadata.body.blob_version };
      observations.push(state); observe({ phase: 'unavailable-source-state', ...state });
      if (state.scanStatus === 'UNRESOLVED') {
        assert.equal(state.blobVersion, source.etag.replace(/^"|"$/g, '')); unresolvedAt ??= now();
        if (now() - unresolvedAt >= windowMs) break;
      } else {
        unresolvedAt = undefined;
      }
      await sleep(Math.min(1000, remaining(deadline)));
    }
    const sql = await readFailureState({ ...source, deadline }); remaining(deadline);
    assert.equal(sql.complete, true); assert.equal(sql.documentId, source.documentId); assert.equal(sql.scanStatus, 'UNRESOLVED');
    assert.equal(sql.blobVersion, source.etag.replace(/^"|"$/g, '')); assert.equal(sql.extractedTextBytes, 0);
    assert.equal(sql.cleanRevisionCount, 0); assert.equal(sql.uploadOutboxCount, 0);
    const search = await readRawSearch({ documentId: source.documentId, absent: true, deadline }); remaining(deadline);
    assert.equal(search.succeeded, true); assert.equal(search.directlyObserved, true); assert.equal(search.absent, true); assert.equal(search.documentId, source.documentId);
    let terminalFailure;
    if (readTerminalFailure) {
      for (;;) {
        terminalFailure = await readTerminalFailure({ source, receipt, deadline }); remaining(deadline);
        assert.equal(terminalFailure.directlyObserved, true);
        assert.equal(terminalFailure.instanceId, receipt.processingId);
        assert.ok(['Pending', 'Running', 'Failed'].includes(terminalFailure.runtimeStatus),
          'Replay source resolved before its failure was established');
        if (terminalFailure.runtimeStatus === 'Failed') {
          assert.ok(terminalFailure.events.some(event => event.EventType === 'TaskCompleted' && event.FunctionName === 'recordProcessingFailure'),
            'Terminal replay source must have recorded its failed delivery');
          break;
        }
        await sleep(Math.min(1000, remaining(deadline)));
      }
      observe({ phase: 'original-source-terminal-failure', history: terminalFailure });
    }
    const stillPaused = await controlEngine({ action: 'inspect', expected: initial, deadline }); remaining(deadline);
    assert.equal(stillPaused.pid, initial.pid); assert.equal(stillPaused.startTicks, initial.startTicks);
    assert.ok(['T', 't'].includes(stillPaused.state)); assert.equal(stillPaused.socketReady, false);
    const resumed = await controlEngine({ action: 'resume', expected: initial, deadline: restorationDeadline }); remaining(restorationDeadline);
    assert.equal(resumed.socketReady, true); assert.equal(resumed.pid, initial.pid); assert.equal(resumed.startTicks, initial.startTicks);
    restored = true; const control = await healthy('after', restorationDeadline);
    result = { succeeded: true, directlyObserved: true, initial, paused, stillPaused, resumed, source, receipt, observations,
      sql, search, baseline, control, terminalFailure, terminalFailureVerified: Boolean(terminalFailure), observedWindowMs: observations.at(-1).at - unresolvedAt, minimumWindowMs: windowMs,
      originalSourceOutcomeClaimed: false, scope: 'actual ClamAV daemon paused inside one owned scanner container; no clean result or publication during the observed outage' };
  } catch (error) { failure = error; }
  finally {
    if (changed && !restored) {
      try {
        const resumed = await controlEngine({ action: 'resume', expected: initial, deadline: restorationDeadline });
        assert.equal(resumed.socketReady, true); restored = true;
      } catch (error) { failure = Object.assign(new AggregateError([failure, error].filter(Boolean), 'Scanner outage and engine restoration failed'),
        { code: 'GLOBALSTACK_SCANNER_RESTORATION_FAILED' }); }
    }
  }
  if (failure) throw failure;
  return { ...result, engineRestored: true };
}
