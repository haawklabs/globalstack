import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyDocumentApplicationRollback } from './document-application-rollback.mjs';
function fixture() {
  const originalImage = 'owned.azurecr.io/worker@sha256:' + 'a'.repeat(64), badImage = 'owned.azurecr.io/worker-bad@sha256:' + 'b'.repeat(64);
  let image = originalImage, sequence = 0, replayCalls = 0;
  const applied = [];
  const state = { succeeded: true, documentId: 'retained', sql: { complete: true, revisions: 1 },
    search: { directlyObserved: true, absent: false, documentId: 'retained', revisionId: 'revision' } };
  const replay = { succeeded: true, before: { complete: true, revisionId: 'revision' },
    after: { complete: true, revisionId: 'revision' }, eventSha256: 'd'.repeat(64), sourceSha256: 'e'.repeat(64),
    durable: { directlyObserved: true, instanceId: 'f'.repeat(64), runtimeStatus: 'Completed' } };
  const options = { originalImage, badImage, originalDockerImageId: 'sha256:' + 'a'.repeat(64), deadline: 10000, restorationDeadline: 20000, now: () => 1,
    readWorker: async () => ({ status: 200, imageReference: image, runtimeImage: { directlyObserved: true, dockerImageId: 'sha256:' + 'a'.repeat(64), badWorkerRetired: true }, body: { searchIndex: 'documents', worker: { instanceId: `worker-${sequence}` } } }),
    applyImage: async value => { applied.push(value); image = value.imageReference; sequence++; return { succeeded: true }; },
    readBadRevision: async () => ({ directlyObserved: true, imageReference: badImage, previousWorkerRetired: true,
      startupMarker: 'GLOBALSTACK_BAD_REVISION_STARTED=functions-entrypoint-v1', logSha256: 'c'.repeat(64), functionStatus: 404 }),
    readRetainedState: async () => structuredClone(state), replayRetainedEvent: async () => ({ ...structuredClone(replay), executionReceipt: { invocationId: `${++replayCalls}1111111-1111-4111-8111-111111111111` } }),
    healthyControl: async () => ({ uploadStatus: 202, scanStatus: 'CLEAN', matchingSearchResults: 1 }) };
  return { options, applied };
}
test('actual bad-image activation and rollback require retained state replay and fresh processing', async () => {
  const f = fixture(), result = await verifyDocumentApplicationRollback(f.options);
  assert.equal(result.succeeded, true);
  assert.deepEqual(f.applied.map(value => value.imageReference), [f.options.badImage, f.options.originalImage]);
  assert.equal(result.originalConfigurationRestored, true);
});
for (const property of ['previousWorkerRetired', 'startupMarker', 'imageReference', 'functionStatus']) {
  test(`missing or wrong ${property} evidence cannot establish rollback and still restores`, async () => {
    const f = fixture(), read = f.options.readBadRevision;
    f.options.readBadRevision = async args => { const bad = await read(args); delete bad[property]; return bad; };
    await assert.rejects(verifyDocumentApplicationRollback(f.options));
    assert.equal(f.applied.at(-1).imageReference, f.options.originalImage);
  });
}
test('a changed retained SQL result fails even when the replacement application becomes healthy', async () => {
  const f = fixture(), read = f.options.readRetainedState; let calls = 0;
  f.options.readRetainedState = async args => { const state = await read(args); if (++calls > 1) state.sql.revisions++; return state; };
  await assert.rejects(verifyDocumentApplicationRollback(f.options));
  assert.equal(f.applied.at(-1).imageReference, f.options.originalImage);
});
test('rollback restoration failure remains unsafe', async () => {
  const f = fixture(), apply = f.options.applyImage;
  f.options.applyImage = args => args.restoring ? { succeeded: false } : apply(args);
  await assert.rejects(verifyDocumentApplicationRollback(f.options), error => error.code === 'GLOBALSTACK_APPLICATION_ROLLBACK_RESTORATION_FAILED');
});

test('an unrelated replay cannot substitute for the retained original event', async () => {
  const f = fixture(), replay = f.options.replayRetainedEvent; let calls = 0;
  f.options.replayRetainedEvent = async options => { const result = await replay(options); if (++calls > 1) result.eventSha256 = '0'.repeat(64); return result; };
  await assert.rejects(verifyDocumentApplicationRollback(f.options));
});
test('ARM image settings without actual restored image proof cannot pass', async () => {
  const f = fixture(), read = f.options.readWorker; let calls = 0;
  f.options.readWorker = async options => { const result = await read(options); if (++calls > 1) result.runtimeImage.dockerImageId = 'sha256:' + '0'.repeat(64); return result; };
  await assert.rejects(verifyDocumentApplicationRollback(f.options));
});

test('a bounded transport timeout during worker readiness retries without reapplying the image', async () => {
  const f = fixture(), read = f.options.readWorker, observations = []; let calls = 0;
  f.options.readWorker = async args => { if (++calls === 1) throw Object.assign(Error('Synthetic cold-start timeout'),
    { name: 'AbortError', cause: { name: 'TimeoutError' } }); return read(args); };
  f.options.sleep = async () => {}; f.options.observe = event => observations.push(event);
  assert.equal((await verifyDocumentApplicationRollback(f.options)).succeeded, true);
  assert.equal(observations.filter(event => event.phase === 'worker-observation-retry').length, 1);
  assert.equal(f.applied.length, 2);
});

test('persistent readiness transport failures exhaust the deadline before any fault is applied', async () => {
  const f = fixture(); let clock = 0;
  f.options.now = () => clock; f.options.sleep = async ms => { clock += ms; };
  f.options.readWorker = async () => { throw Object.assign(Error('Synthetic connection reset'), { code: 'ECONNRESET' }); };
  await assert.rejects(verifyDocumentApplicationRollback(f.options), /deadline/);
  assert.equal(f.applied.length, 0);
});
