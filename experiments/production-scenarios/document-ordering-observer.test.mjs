import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseOrderingLogRecords, createDocumentOrderingObserver } from './document-ordering-observer.mjs';

test('ordering log parsing preserves actual native records and Azure console envelopes', () => {
  const native = { stage: 'source_read_completed', processingId: 'a'.repeat(64), correlationId: 'source' };
  const scanner = { stage: 'scanner_completed', contentHash: 'b'.repeat(64), correlationId: 'source', status: 'clean' };
  const text = `2026-11-16T19:00:00Z ${JSON.stringify(native)}\n${JSON.stringify({ TimeStamp: '2026-11-16T19:00:01Z', Log: JSON.stringify(scanner) })}\n`;
  assert.deepEqual(parseOrderingLogRecords(text), [native, scanner]);
});

test('unstructured host messages and an incomplete growing tail provide no application evidence', () => {
  assert.deepEqual(parseOrderingLogRecords('host {not-json}\n{"Log":"not a structured application message"}\n{"stage":"source_read_completed"'), []);
});


test('completed old work waits for its exact scanner record without changing the ordering deadline', async () => {
  const expected = { processingId: 'a'.repeat(64), uploadKey: 'root', blobVersion: 'old', sha256: 'b'.repeat(64), deadline: Date.now() + 2000 };
  const matching = { stage: 'scanner_completed', correlationId: 'root', contentHash: expected.sha256, status: 'clean' };
  const captures = [], retained = [];
  const observer = createDocumentOrderingObserver({ scope: { c: { app: 'scanner-resource' } }, config: {},
    scannerImage: 'scanner-image', retainPrivate: async value => retained.push(value),
    environment: { readWorkerInstance: async () => ({ name: 'documentWorkflow', instanceId: expected.processingId,
      input: { rootCorrelationId: expected.uploadKey, version: expected.blobVersion, correlationId: expected.processingId },
      runtimeStatus: 'Completed', output: { state: 'stale' } }) },
    readRuntimeLogStreams: async input => {
      captures.push(input);
      return { directlyObserved: true, resourceId: input.resourceId, image: input.image,
        text: JSON.stringify(captures.length === 1 ? { ...matching, contentHash: 'c'.repeat(64) } : matching) };
    } });
  const result = await observer.readOlderFinished(expected);
  assert.equal(result.runtimeStatus, 'Completed'); assert.equal(result.outputState, 'stale');
  assert.equal(result.scannerContentSha256, expected.sha256);
  assert.equal(captures.length, 2); assert.ok(captures.every(input => input.deadline === expected.deadline));
  assert.equal(retained.filter(value => value.kind === 'runtime-log').length, 2);
});

test('a missing matching scanner record fails at the original deadline', async () => {
  const expected = { processingId: 'a'.repeat(64), uploadKey: 'root', blobVersion: 'old', sha256: 'b'.repeat(64), deadline: Date.now() + 50 };
  const retained = [];
  const observer = createDocumentOrderingObserver({ scope: { c: { app: 'scanner-resource' } }, config: {},
    scannerImage: 'scanner-image', retainPrivate: async value => retained.push(value),
    environment: { readWorkerInstance: async () => ({ name: 'documentWorkflow', instanceId: expected.processingId,
      input: { rootCorrelationId: expected.uploadKey, version: expected.blobVersion, correlationId: expected.processingId },
      runtimeStatus: 'Completed', output: { state: 'stale' } }) },
    readRuntimeLogStreams: async input => ({ directlyObserved: true, resourceId: input.resourceId, image: input.image,
      text: JSON.stringify({ stage: 'scanner_completed', correlationId: 'different-root', contentHash: expected.sha256, status: 'clean' }) }) });
  await assert.rejects(observer.readOlderFinished(expected));
  assert.ok(retained.some(value => value.kind === 'runtime-log'));
});
