import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyDocumentDeadLetterReplay } from './document-dead-letter-replay.mjs';

const processingId = 'a'.repeat(64), sha256 = 'b'.repeat(64), revisionId = 'c'.repeat(64);
function setup({ changedBroker = false, changedSource = false, duplicate = false, uncertain = false, native = false } = {}) {
  const calls = [], captures = [];
  const source = { documentId: 'owned-doc', uploadKey: 'owned-upload', blobUrl: 'https://owned.invalid/landing/test.txt',
    etag: '"original-version"', sha256 };
  const input = { correlationId: processingId, rootCorrelationId: source.uploadKey, blobUrl: source.blobUrl,
    version: 'original-version', tenant: 'owned-tenant' };
  const message = { message_id: processingId, correlation_id: source.uploadKey,
    body: { reason: 'processing_retries_exhausted', event: input },
    application_properties: { category: 'document_processing', DeadLetterReason: 'DocumentProcessingFailed' } };
  let reads = 0, instances = 0;
  const makeHandle = (id, replacement = false) => ({ message,
    ...(native ? { brokerMessageId: replacement && changedBroker ? 'different' : 'broker-1' }
      : { observation: { sequenceNumber: replacement && changedBroker ? 'different' : 'broker-1' } }),
    close: async () => calls.push(`close-${id}`),
    ...(native ? { settle: async operation => {
      assert.equal(operation, 'complete'); calls.push('complete');
      if (uncertain) throw Error('Synthetic lost acknowledgement');
      return { commitConfirmed: true, operation, processExit: { code: 0 } };
    } } : { complete: async () => {
      calls.push('complete'); if (uncertain) throw Error('Synthetic lost acknowledgement');
      return { acknowledged: true, messageId: processingId };
    } }),
  });
  const options = { tenantId: input.tenant, deadline: Date.now() + 10000,
    outage: { succeeded: true, engineRestored: true, terminalFailureVerified: true, source, receipt: { directlyObserved: true,
      documentId: source.documentId, processingId, blobVersion: input.version },
    sql: { scanStatus: 'UNRESOLVED', cleanRevisionCount: 0 }, search: { absent: true } },
    readDeadLetter: async () => {
      reads++; calls.push(`receive-${reads}`);
      return reads === 1 ? makeHandle('original') : reads === 2 ? makeHandle('reacquired', true)
        : duplicate && reads === 3 ? makeHandle('duplicate') : null;
    },
    readSource: async () => ({ status: 200, bodySha256: changedSource ? 'd'.repeat(64) : sha256, headers: { etag: source.etag } }),
    readInstance: async () => ({ name: 'documentWorkflow', instanceId: processingId, input,
      runtimeStatus: instances++ === 0 ? 'Failed' : 'Completed', historyEvents: instances === 1
        ? [{ EventType: 'TaskFailed', FunctionName: 'scanAndStore' }]
        : [{ EventType: 'TaskCompleted', FunctionName: 'scanAndStore' }] }),
    restart: async ({ expected }) => { assert.deepEqual(expected.input, input); calls.push('restart'); return { accepted: true }; },
    readFailureState: async () => ({ complete: true, documentId: source.documentId, scanStatus: 'CLEAN',
      cleanRevisionCount: 1, blobVersion: input.version }),
    readLogicalState: async () => ({ complete: true, documentCount: 1, blobVersion: input.version, revisionId,
      logicalSha256: 'e'.repeat(64) }),
    readEngineEvidence: async () => ({ individualEngineVerified: true, revisionId, blobVersion: input.version,
      engines: [{ engine: 'clamav', status: 'clean' }, { engine: 'yara', status: 'clean' }] }),
    readRawSearch: async () => { calls.push('search-recovered'); return { succeeded: true, directlyObserved: true,
      absent: false, documentId: source.documentId, revisionId }; },
    retainPrivate: async value => captures.push(value),
  };
  return { options, calls, captures };
}

test('DLQ replay polls again when a restarted instance has no history yet', async () => {
  const { options } = setup({});
  const read = options.readInstance; let reads = 0;
  options.readInstance = async () => {
    if (++reads !== 2) return read();
    return { name: 'documentWorkflow', instanceId: options.outage.receipt.processingId, runtimeStatus: 'Pending' };
  };
  options.sleep = async () => {};
  const result = await verifyDocumentDeadLetterReplay(options);
  assert.equal(result.succeeded, true); assert.equal(reads, 3);
});

for (const native of [false, true]) test(`DLQ replay binds original failure and settles after independent recovery (native=${native})`, async () => {
  const { options, calls, captures } = setup({ native });
  const result = await verifyDocumentDeadLetterReplay(options);
  assert.equal(result.succeeded, true); assert.equal(result.originalInputPreserved, true);
  assert.equal(result.sql.cleanRevisionCount, 1); assert.equal(result.duplicateReplayRestarted, false);
  assert.ok(calls.indexOf('close-original') < calls.indexOf('restart'));
  assert.ok(calls.indexOf('search-recovered') < calls.indexOf('complete'));
  assert.equal(calls.filter(item => item === 'restart').length, 1);
  assert.deepEqual(captures.map(item => item.phase), ['original-dead-letter', 'recovered-instance']);
});

for (const change of ['changedSource', 'changedBroker', 'duplicate', 'uncertain']) test(`DLQ replay refuses ${change} without hiding uncertainty`, async () => {
  const { options, calls } = setup({ [change]: true });
  await assert.rejects(verifyDocumentDeadLetterReplay(options));
  if (change === 'changedSource') assert.ok(!calls.includes('restart'));
  if (change === 'changedBroker') assert.ok(!calls.includes('complete'));
  if (change === 'duplicate') assert.ok(calls.includes('close-duplicate'));
  assert.ok(calls.filter(item => item === 'complete').length <= 1);
  assert.ok(calls.filter(item => item === 'restart').length <= 1);
});

test('DLQ replay never completes a repaired delivery when Search still contains the wrong revision', async () => {
  const { options, calls } = setup();
  options.readRawSearch = async () => ({ succeeded: true, directlyObserved: true, absent: false,
    documentId: options.outage.source.documentId, revisionId: 'wrong' });
  await assert.rejects(verifyDocumentDeadLetterReplay(options)); assert.ok(!calls.includes('complete'));
});

test('an unresolved intermediate outage cannot be mistaken for a failed delivery eligible for replay', async () => {
  const f = setup();
  delete f.options.outage.terminalFailureVerified;
  await assert.rejects(verifyDocumentDeadLetterReplay(f.options), /terminal failed source/);
  assert.equal(f.calls.length, 0);
});
