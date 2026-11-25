import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readDocumentDurableHistory, summarizeDocumentDurableHistory } from './document-durable-history.mjs';
const expected = { processingId: 'a'.repeat(64), uploadKey: 'same-upload', blobVersion: 'version-1' };
const instance = () => ({ name: 'documentWorkflow', instanceId: expected.processingId, runtimeStatus: 'Running',
  input: { correlationId: expected.processingId, rootCorrelationId: expected.uploadKey, version: expected.blobVersion },
  historyEvents: [{ EventType: 'TaskFailed', FunctionName: 'scanAndStore', Timestamp: '2026-11-16T17:00:01Z',
    ScheduledTime: '2026-11-16T17:00:00Z', Input: 'private body', Details: 'private diagnostic', Reason: 'private reason' },
  { EventType: 'TimerFired', Timestamp: '2026-11-16T17:00:01Z', FireAt: '2026-11-16T17:00:03Z' }] });
test('exact-source history retains original timing fields without exposing activity payloads or claiming delay bounds', () => {
  const value = summarizeDocumentDurableHistory(instance(), expected);
  assert.equal(value.events[1].Timestamp, '2026-11-16T17:00:01Z');
  assert.equal(value.events[1].FireAt, '2026-11-16T17:00:03Z');
  assert.equal(value.timingBoundsEstablished, false);
  assert.ok(!JSON.stringify(value).includes('private'));
});
test('a different upload, version or instance cannot substitute for the source under test', () => {
  for (const field of ['processingId', 'uploadKey', 'blobVersion']) {
    assert.throws(() => summarizeDocumentDurableHistory(instance(), { ...expected, [field]: field === 'processingId' ? 'b'.repeat(64) : 'wrong' }));
  }
});
test('raw history is retained privately and malformed or truncated histories cannot qualify', async () => {
  const captured = [];
  const result = await readDocumentDurableHistory({ expected, deadline: Date.now() + 10000,
    request: async path => { assert.ok(path.includes(expected.processingId)); return { status: 202, body: instance() }; },
    retainPrivate: async value => captured.push(value) });
  assert.equal(captured[0].body.historyEvents[0].Input, 'private body'); assert.equal(result.directlyObserved, true);
  const bad = instance(); bad.historyEvents[0].ScheduledTime = 'invalid';
  assert.throws(() => summarizeDocumentDurableHistory(bad, expected));
  await assert.rejects(readDocumentDurableHistory({ expected, deadline: Date.now() + 10000 }));
});
