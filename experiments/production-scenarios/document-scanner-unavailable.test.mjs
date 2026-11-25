import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyDocumentScannerUnavailable } from './document-scanner-unavailable.mjs';
import { parseScannerEngineObservation } from './document-scanner-engine-control.mjs';

function fixture() {
  let clock = 0, paused = false; const actions = [], documentId = '11111111-1111-4111-8111-111111111111';
  return { actions, options: { deadline: 100000, restorationDeadline: 150000, now: () => clock,
    sleep: async ms => { clock += ms; }, healthyControl: async () => ({ uploadStatus: 202, scanStatus: 'CLEAN', matchingSearchResults: 1 }),
    controlEngine: async ({ action }) => { actions.push(action); if (action === 'pause') paused = true; if (action === 'resume') paused = false;
      return { pid: 7, startTicks: 123, state: paused ? 'T' : 'S', socketReady: !paused }; },
    uploadSource: async () => ({ status: 202, documentId, etag: '"version"' }),
    readEventReceipt: async () => ({ directlyObserved: true, documentId, blobVersion: 'version' }),
    readMetadata: async () => ({ status: 200, body: { documentId, scan_status: 'UNRESOLVED', blob_version: 'version' } }),
    readFailureState: async () => ({ complete: true, documentId, scanStatus: 'UNRESOLVED', blobVersion: 'version', extractedTextBytes: 0, cleanRevisionCount: 0, uploadOutboxCount: 0 }),
    readRawSearch: async () => ({ succeeded: true, directlyObserved: true, absent: true, documentId }),
  } };
}
test('an actual paused daemon cannot produce a clean result and must resume before the fresh healthy control', async () => {
  const f = fixture(), result = await verifyDocumentScannerUnavailable(f.options);
  assert.equal(result.succeeded, true); assert.equal(result.engineRestored, true); assert.equal(result.observedWindowMs, 30000);
  assert.deepEqual(f.actions, ['inspect', 'pause', 'inspect', 'resume']);
});
test('a clean result during engine unavailability fails and still resumes the daemon', async () => {
  const f = fixture(); f.options.readMetadata = async () => ({ status: 200, body: { documentId: '11111111-1111-4111-8111-111111111111', scan_status: 'CLEAN' } });
  await assert.rejects(verifyDocumentScannerUnavailable(f.options)); assert.equal(f.actions.at(-1), 'resume');
});
test('a pending observation resets the uninterrupted unresolved window', async () => {
  const f = fixture(), read = f.options.readMetadata; let calls = 0;
  f.options.readMetadata = async () => {
    const result = await read();
    if (++calls === 20) result.body.scan_status = 'PENDING';
    return result;
  };
  const result = await verifyDocumentScannerUnavailable(f.options);
  assert.equal(result.observedWindowMs, 30000);
  assert.equal(result.observations.at(-1).at, 50000);
});
test('unrelated event evidence cannot pass merely because no search result exists', async () => {
  const f = fixture(); f.options.readEventReceipt = async () => ({ directlyObserved: false });
  await assert.rejects(verifyDocumentScannerUnavailable(f.options)); assert.equal(f.actions.at(-1), 'resume');
});
test('uncertain engine restoration remains unsafe', async () => {
  const f = fixture(), control = f.options.controlEngine;
  f.options.readEventReceipt = async () => { throw Error('No receipt'); };
  f.options.controlEngine = options => options.action === 'resume' ? Promise.reject(Error('Cannot resume')) : control(options);
  await assert.rejects(verifyDocumentScannerUnavailable(f.options), error => error.code === 'GLOBALSTACK_SCANNER_RESTORATION_FAILED');
});
test('engine console output requires one bounded actual process observation', () => {
  const state = { action: 'pause', pid: 7, startTicks: 123, state: 'T', socketReady: false, commandSha256: 'a'.repeat(64), unrelated: 'discard' };
  const text = 'GLOBALSTACK_ENGINE_STATE=' + JSON.stringify(state);
  assert.equal(parseScannerEngineObservation(text, 'pause').unrelated, undefined);
  assert.throws(() => parseScannerEngineObservation(text + '\n' + text, 'pause'));
  assert.throws(() => parseScannerEngineObservation(text, 'resume'));
  assert.throws(() => parseScannerEngineObservation('GLOBALSTACK_ENGINE_STATE=' + JSON.stringify({ ...state, pid: 1 }), 'pause'));
});

test('replay preparation holds the daemon paused until the exact failed orchestration recorded its delivery', async () => {
  const f = fixture(); let reads = 0;
  f.options.readEventReceipt = async () => ({ directlyObserved: true,
    documentId: '11111111-1111-4111-8111-111111111111', blobVersion: 'version', processingId: 'a'.repeat(64) });
  f.options.readTerminalFailure = async () => {
    assert.notEqual(f.actions.at(-1), 'resume'); reads++;
    return { directlyObserved: true, instanceId: 'a'.repeat(64), runtimeStatus: reads < 3 ? 'Running' : 'Failed',
      events: reads < 3 ? [] : [{ EventType: 'TaskCompleted', FunctionName: 'recordProcessingFailure' }] };
  };
  const result = await verifyDocumentScannerUnavailable(f.options);
  assert.equal(reads, 3); assert.equal(result.terminalFailureVerified, true); assert.equal(result.engineRestored, true);
});

test('intermediate unresolved state and an unrelated or unrecorded failure cannot prepare a replay', async () => {
  for (const value of [
    { directlyObserved: true, instanceId: 'wrong', runtimeStatus: 'Failed', events: [] },
    { directlyObserved: true, instanceId: 'a'.repeat(64), runtimeStatus: 'Completed', events: [] },
    { directlyObserved: true, instanceId: 'a'.repeat(64), runtimeStatus: 'Failed', events: [] },
  ]) {
    const f = fixture();
    f.options.readEventReceipt = async () => ({ directlyObserved: true,
      documentId: '11111111-1111-4111-8111-111111111111', blobVersion: 'version', processingId: 'a'.repeat(64) });
    f.options.readTerminalFailure = async () => value;
    await assert.rejects(verifyDocumentScannerUnavailable(f.options)); assert.equal(f.actions.at(-1), 'resume');
  }
});
