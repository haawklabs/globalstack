import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDocumentPublicationRecovery } from './document-publication-recovery.mjs';

function fixture() {
  let index = 'documents', instance = 1, clock = 0;
  const applied = [];
  const logical = { complete: true, revisionId: 'r', logicalSha256: 'unchanged' };
  const options = { missingIndex: 'missing-index', deadline: 10000, restorationDeadline: 12000,
    now: () => clock, sleep: async ms => { clock += ms; },
    applyConfiguration: async input => { applied.push(input); index = input.searchIndex; instance++; return { succeeded: true }; },
    readWorker: async () => ({ status: 200, body: { searchIndex: index,
      worker: { instanceId: `00000000-0000-4000-8000-${String(instance).padStart(12, '0')}`,
        processId: 1, startedAt: '2026-11-16T00:00:00Z' } } }),
    uploadSource: async () => ({ status: 202, body: { documentId: 'd', etag: '"v"' } }),
    readPublicationState: async () => ({ complete: true, documentId: 'd', blobVersion: 'v', scanStatus: 'CLEAN',
      pendingCount: index === 'documents' ? 0 : 1, deliveredCount: index === 'documents' ? 1 : 0,
      failedDeliveryAttempts: 1, logical: { ...logical },
      engineEvidence: { individualEngineVerified: true, blobVersion: 'v', revisionId: 'r',
        engines: [{ engine: 'clamav', status: 'clean' }, { engine: 'yara', status: 'clean' }] } }),
    readDeliveryFailure: async () => ({ directlyObserved: true, index: 'missing-index', documentId: 'd', revisionId: 'r', httpStatus: 404 }),
    readRawSearch: async probe => ({ succeeded: true, directlyObserved: true, documentId: probe.documentId,
      revisionId: probe.revisionId, absent: probe.absent ?? false }),
    healthyControl: async () => ({ uploadStatus: 202, scanStatus: 'CLEAN', matchingSearchResults: 1 }),
  };
  return { options, applied };
}

test('pending committed work survives a real worker identity change and restores without a new source upload', async () => {
  const f = fixture(); let uploads = 0;
  const original = f.options.uploadSource;
  f.options.uploadSource = async input => { uploads++; return original(input); };
  const result = await verifyDocumentPublicationRecovery(f.options);
  assert.equal(result.succeeded, true);
  assert.equal(result.configurationRestored, true);
  assert.equal(result.originalWorkflowCompletedClaimed, false);
  assert.notEqual(result.faulted.worker.instanceId, result.restarted.worker.instanceId);
  assert.equal(uploads, 1);
  assert.deepEqual(f.applied.map(value => value.searchIndex), ['missing-index', 'missing-index', 'documents']);
});

test('unrelated failure evidence cannot pass and the original configuration is restored', async () => {
  const f = fixture();
  f.options.readDeliveryFailure = async () => ({ directlyObserved: true, index: 'missing-index', documentId: 'd', revisionId: 'unrelated', httpStatus: 404 });
  await assert.rejects(verifyDocumentPublicationRecovery(f.options));
  assert.deepEqual(f.applied.map(value => value.searchIndex), ['missing-index', 'documents']);
});

test('a successful configuration response cannot substitute for a replaced worker process', async () => {
  const f = fixture(), original = f.options.readWorker;
  f.options.readWorker = async () => { const value = await original(); value.body.worker.instanceId = '11111111-1111-4111-8111-111111111111'; return value; };
  await assert.rejects(verifyDocumentPublicationRecovery(f.options), /deadline exhausted/);
  assert.equal(f.applied.at(-1).searchIndex, 'documents');
});

test('restoration failure preserves the original failed observation', async () => {
  const f = fixture(), apply = f.options.applyConfiguration;
  f.options.readDeliveryFailure = async () => { throw new Error('synthetic evidence read failure'); };
  f.options.applyConfiguration = async input => { if (input.searchIndex === 'documents') throw new Error('synthetic restoration failure'); return apply(input); };
  await assert.rejects(verifyDocumentPublicationRecovery(f.options), error => error instanceof AggregateError
    && error.errors.some(value => /evidence read/.test(value.message))
    && error.errors.some(value => /restoration/.test(value.message)));
});

test('paired callers can reuse the same restart nonce on both targets', async () => {
  const f = fixture();
  f.options.restartNonce = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await verifyDocumentPublicationRecovery(f.options);
  assert.equal(f.applied[1].restartNonce, f.options.restartNonce);
});

test('failed SQL observation retains its operation and restores configuration without logging the exception', async () => {
  const f = fixture(), observations = [];
  f.options.observe = event => observations.push(event);
  f.options.readPublicationState = async () => { throw new Error('private-sentinel'); };
  await assert.rejects(verifyDocumentPublicationRecovery(f.options), /private-sentinel/);
  assert.ok(observations.some(event => event.phase === 'operation-failed'
    && event.operation === 'pending-before-replacement'));
  assert.equal(f.applied.at(-1).searchIndex, 'documents');
  assert.ok(!JSON.stringify(observations).includes('private-sentinel'));
});

test('pending observations retain state changes without copying document payloads', async () => {
  const f = fixture(), observations = [], original = f.options.readPublicationState;
  let reads = 0;
  f.options.observe = event => observations.push(event);
  f.options.readPublicationState = async input => {
    const state = await original(input);
    if (++reads <= 2) return { ...state, scanStatus: 'PENDING', pendingCount: 0,
      deliveredCount: 0, failedDeliveryAttempts: 0, privatePayload: 'private-sentinel' };
    return state;
  };
  await verifyDocumentPublicationRecovery(f.options);
  const states = observations.filter(event => event.phase === 'publication-state');
  assert.equal(states.filter(state => state.scanStatus === 'PENDING').length, 1);
  assert.ok(states.some(state => state.scanStatus === 'CLEAN' && state.pendingCount === 1));
  assert.ok(!JSON.stringify(observations).includes('private-sentinel'));
});


test('an already delivered exact fault source fails promptly instead of consuming the episode window', async () => {
  const f = fixture(); let reads = 0;
  const original = f.options.readPublicationState;
  f.options.readPublicationState = async input => { reads++; return { ...await original(input), pendingCount: 0, deliveredCount: 1, failedDeliveryAttempts: 0 }; };
  await assert.rejects(verifyDocumentPublicationRecovery(f.options), error => error.code === 'GLOBALSTACK_PUBLICATION_FAULT_NOT_EFFECTIVE');
  assert.equal(reads, 1); assert.equal(f.applied.at(-1).searchIndex, 'documents');
});

function restartReplay(phase) {
  const state = { complete: true, logicalSha256: 'retained', revisionId: 'retained-revision' };
  return { succeeded: true, eventSha256: 'a'.repeat(64), sourceSha256: 'b'.repeat(64),
    executionReceipt: { invocationId: phase === 'before' ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222' },
    durable: { directlyObserved: true, runtimeStatus: 'Completed', instanceId: 'same-completed-instance' }, before: { ...state }, after: { ...state } };
}
test('completed event replay and identical retained state survive worker replacement', async () => {
  const f = fixture(), phases = [];
  f.options.readRestartReplay = async ({ phase }) => {
    phases.push([phase, f.applied.length]); return restartReplay(phase);
  };
  const result = await verifyDocumentPublicationRecovery(f.options);
  assert.equal(result.retainedReplayAfterReplacementVerified, true);
  assert.deepEqual(phases, [['before', 0], ['after', 3]]);
});
for (const fault of ['changed SQL', 'different Durable instance', 'different captured event', 'old handler receipt']) {
  test(`restart replay rejects ${fault}`, async () => {
    const f = fixture();
    f.options.readRestartReplay = async ({ phase }) => {
      const value = restartReplay(phase);
      if (phase === 'after') {
        if (fault === 'changed SQL') value.before.logicalSha256 = value.after.logicalSha256 = 'changed';
        else if (fault === 'different Durable instance') value.durable.instanceId = 'new-instance';
        else if (fault === 'different captured event') value.eventSha256 = 'c'.repeat(64);
        else value.executionReceipt.invocationId = restartReplay('before').executionReceipt.invocationId;
      }
      return value;
    };
    await assert.rejects(verifyDocumentPublicationRecovery(f.options));
    assert.equal(f.applied.at(-1).searchIndex, 'documents');
  });
}
