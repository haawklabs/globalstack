import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDocumentBrokenFilter } from './document-broken-filter.mjs';
function fixture() {
  let clock = 0, prefix = '/blobServices/default/containers/landing/blobs/';
  const applied = [], workerId = '/owned/worker';
  const options = { workerId, wrongPrefix: '/blobServices/default/containers/missing-012345abcdef/blobs/',
    deadline: 10000, restorationDeadline: 20000, windowMs: 1000, now: () => clock, sleep: async ms => { clock += ms; },
    healthyControl: async () => ({ uploadStatus: 202, scanStatus: 'CLEAN', matchingSearchResults: 1 }),
    applyFilter: async ({ subjectBeginsWith }) => { prefix = subjectBeginsWith; applied.push(prefix); return { succeeded: true }; },
    readFilter: async () => ({ status: 200, body: { properties: { destination: { properties: { resourceId: `${workerId}/functions/documentUploaded` } },
      filter: { subjectBeginsWith: prefix, isSubjectCaseSensitive: true, includedEventTypes: ['Microsoft.Storage.BlobCreated', 'Microsoft.Storage.BlobDeleted'] } } } }),
    uploadSource: async () => ({ status: 202, documentId: '11111111-1111-4111-8111-111111111111', blobUrl: 'https://owned/landing/source' }),
    readAbsence: async () => ({ durable: { complete: true, matchingInstances: 0 }, sql: { complete: true, documents: 0, revisions: 0, outbox: 0 }, search: { complete: true, count: 0 } }) };
  return { options, applied };
}
test('wrong deployed filter drops the live source and restoration requires a fresh healthy control', async () => {
  const f = fixture(), result = await verifyDocumentBrokenFilter(f.options);
  assert.equal(result.succeeded, true); assert.equal(result.originalSourceReplayed, false);
  assert.equal(result.observations.length, 2); assert.equal(f.applied.length, 2);
});
test('a matching orchestration prevents a pass and still restores the filter', async () => {
  const f = fixture(), read = f.options.readAbsence;
  f.options.readAbsence = async () => { const state = await read(); state.durable.matchingInstances = 1; return state; };
  await assert.rejects(verifyDocumentBrokenFilter(f.options)); assert.equal(f.applied.length, 2);
});
test('a failed repaired control remains failed despite successful configuration restoration', async () => {
  const f = fixture(), healthy = f.options.healthyControl;
  f.options.healthyControl = options => options.phase === 'after' ? { uploadStatus: 202, scanStatus: 'PENDING', matchingSearchResults: 0 } : healthy(options);
  await assert.rejects(verifyDocumentBrokenFilter(f.options)); assert.equal(f.applied.length, 2);
});
test('unverified restoration remains an explicit combined failure', async () => {
  const f = fixture(), apply = f.options.applyFilter;
  f.options.readAbsence = async () => { throw Error('Observation unavailable'); };
  f.options.applyFilter = options => options.subjectBeginsWith.includes('/landing/') ? { succeeded: false } : apply(options);
  await assert.rejects(verifyDocumentBrokenFilter(f.options), AggregateError);
});

test('an unbounded restoration deadline is rejected before any mutation', async () => {
  const f = fixture(); f.options.restorationDeadline = Infinity;
  await assert.rejects(verifyDocumentBrokenFilter(f.options)); assert.deepEqual(f.applied, []);
});

test('declared settling precedes the source and restored healthy control without replacing failed observations', async () => {
  const f = fixture(), events = [], calls = [];
  const upload = f.options.uploadSource, healthy = f.options.healthyControl;
  f.options.settlingMs = 2000;
  f.options.observe = event => events.push(event);
  f.options.uploadSource = async options => { calls.push({ phase: 'source', at: f.options.now() }); return upload(options); };
  f.options.healthyControl = async options => { calls.push({ phase: options.phase, at: f.options.now() }); return healthy(options); };
  const result = await verifyDocumentBrokenFilter(f.options);
  assert.equal(result.declaredSettlingMs, 2000);
  assert.equal(result.immediateEffectClaimed, false);
  assert.deepEqual(calls, [{ phase: 'before', at: 2000 }, { phase: 'source', at: 4000 }, { phase: 'after', at: 7000 }]);
  assert.equal(events.filter(event => event.phase === 'declared-filter-settling-end').length, 3);
  assert.equal(result.observedWindowMs, 1000);
  const broken = fixture(); broken.options.settlingMs = 2000;
  const read = broken.options.readAbsence;
  broken.options.readAbsence = async () => { const state = await read(); state.search.count = 1; return state; };
  await assert.rejects(verifyDocumentBrokenFilter(broken.options));
  assert.equal(broken.applied.length, 2);
});
