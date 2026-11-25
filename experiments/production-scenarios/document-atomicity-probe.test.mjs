import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDocumentAtomicity } from './document-atomicity-probe.mjs';

function fixture() {
  let clock = 0, removals = 0;
  const options = { expectedDocumentId: 'document', deadline: 90000, restorationDeadline: 100000,
    now: () => clock, sleep: async ms => { clock += ms; },
    fault: { install: async () => ({ directlyObserved: true, attempts: 0 }),
      read: async () => ({ directlyObserved: true, attempts: 1 }),
      remove: async () => { removals++; return { triggerAbsent: true, functionAbsent: true, sequenceAbsent: true }; } },
    uploadSource: async () => ({ status: 202, body: { documentId: 'document', etag: '"version"' } }),
    readState: async () => ({ complete: true, documentId: 'document', scanStatus: 'UNRESOLVED', blobVersion: 'version',
      cleanRevisionCount: 0, uploadOutboxCount: 0, extractedTextBytes: 0 }),
    readRawSearch: async () => ({ succeeded: true, directlyObserved: true, documentId: 'document', absent: true }),
    healthyControl: async () => ({ uploadStatus: 202, scanStatus: 'CLEAN', matchingSearchResults: 1 }),
  };
  return { options, removals: () => removals };
}

test('rollback evidence remains bounded to observed state before fault removal', async () => {
  const f = fixture(), result = await verifyDocumentAtomicity(f.options);
  assert.equal(result.succeeded, true); assert.equal(f.removals(), 1);
  assert.ok(result.observations.at(-1).at - result.observations[0].at >= 30000);
  assert.equal(result.crashAtomicityClaimed, false);
});

test('absence without a genuine trigger attempt cannot earn atomicity credit', async () => {
  const f = fixture(); f.options.fault.read = async () => ({ directlyObserved: true, attempts: 0 });
  await assert.rejects(verifyDocumentAtomicity(f.options), /deadline exhausted/);
  assert.equal(f.removals(), 1);
});

test('partial committed state fails and still removes the fault', async () => {
  for (const change of [{ scanStatus: 'CLEAN' }, { uploadOutboxCount: 1 }, { cleanRevisionCount: 1 }, { extractedTextBytes: 1 }]) {
    const f = fixture(), original = f.options.readState;
    f.options.readState = async () => ({ ...await original(), ...change });
    await assert.rejects(verifyDocumentAtomicity(f.options)); assert.equal(f.removals(), 1);
  }
});

test('cleanup failure is preserved alongside the original failed observation', async () => {
  const f = fixture();
  f.options.readState = async () => { throw new Error('observation failed'); };
  f.options.fault.remove = async () => { throw new Error('cleanup failed'); };
  await assert.rejects(verifyDocumentAtomicity(f.options), error => error instanceof AggregateError && error.errors.length === 2);
});

test('a failed healthy control after removal prevents a passing result', async () => {
  const f = fixture();
  f.options.healthyControl = async ({ phase }) => ({ uploadStatus: 202, scanStatus: phase === 'before' ? 'CLEAN' : 'UNRESOLVED', matchingSearchResults: 1 });
  await assert.rejects(verifyDocumentAtomicity(f.options)); assert.equal(f.removals(), 1);
});
