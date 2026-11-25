import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyDocumentRetryHistory, verifyDocumentTransientRetry } from './document-transient-retry.mjs';
const expected = { processingId: 'a'.repeat(64), uploadKey: 'owned-upload', blobVersion: 'original-version' };
const instance = () => ({ name: 'documentWorkflow', instanceId: expected.processingId, runtimeStatus: 'Completed',
  input: { correlationId: expected.processingId, rootCorrelationId: expected.uploadKey, version: expected.blobVersion },
  historyEvents: [
    { EventType: 'TaskFailed', FunctionName: 'scanAndStore', Timestamp: '2026-11-17T00:00:10.000Z', ScheduledTime: '2026-11-17T00:00:00.000Z' },
    { EventType: 'TimerFired', Timestamp: '2026-11-17T00:00:10.010Z', FireAt: '2026-11-17T00:00:12.000Z' },
    { EventType: 'TaskCompleted', FunctionName: 'scanAndStore', Timestamp: '2026-11-17T00:00:15.000Z', ScheduledTime: '2026-11-17T00:00:12.000Z' },
  ] });
test('Retry bounds use the next real activity schedule rather than compressed timer timestamps', () => {
  const result = verifyDocumentRetryHistory({ instance: instance(), expected });
  assert.equal(result.attemptCount, 2); assert.equal(result.retrySpacing[0].elapsedMs, 2000);
});
for (const fault of ['too-early', 'missing-schedule', 'too-many-attempts', 'failed-result']) test(`Retry bounds refuse ${fault}`, () => {
  const value = instance();
  if (fault === 'too-early') value.historyEvents[2].ScheduledTime = '2026-11-17T00:00:10.500Z';
  if (fault === 'missing-schedule') delete value.historyEvents[2].ScheduledTime;
  if (fault === 'too-many-attempts') value.historyEvents.unshift(...Array.from({ length: 2 }, () => value.historyEvents[0]));
  if (fault === 'failed-result') value.runtimeStatus = 'Failed';
  assert.throws(() => verifyDocumentRetryHistory({ instance: value, expected }));
});
test('Retry bounds accept one second of whole-second queue visibility truncation', () => {
  const value = instance(); value.historyEvents[2].ScheduledTime = '2026-11-17T00:00:11.040Z';
  const result = verifyDocumentRetryHistory({ instance: value, expected });
  assert.equal(result.retrySpacing[0].elapsedMs, 1040); assert.equal(result.minimumSpacingMs, 900);
});
test('A lost pause acknowledgement still requires scanner restoration before returning the error', async () => {
  const actions = [], initial = { socketReady: true, state: 'S', pid: 1, startTicks: 10 };
  await assert.rejects(verifyDocumentTransientRetry({ deadline: Date.now() + 10000, restorationDeadline: Date.now() + 20000,
    controlEngine: async ({ action }) => {
      actions.push(action); if (action === 'pause') throw Error('Synthetic lost acknowledgement'); return initial;
    } }), /lost acknowledgement/);
  assert.deepEqual(actions, ['inspect', 'pause', 'resume']);
});
