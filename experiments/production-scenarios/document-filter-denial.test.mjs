import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDocumentFilterDenial } from './document-filter-denial.mjs';

function fixture() {
  let time = 0, writes = 0, removals = 0;
  const states = [];
  const workerId = '/subscriptions/test/resourceGroups/pilot/providers/Microsoft.Web/sites/worker';
  const options = { workerId, storageEndpoint: 'https://pilot.blob.core.windows.net/', tenantId: 'tenant',
    deadline: 10000, windowMs: 1000, now: () => time, sleep: async ms => { time += ms; },
    positiveControl: async () => ({ uploadStatus: 202, scanStatus: 'CLEAN', matchingSearchResults: 1 }),
    readFilter: async () => ({ status: 200, body: { properties: {
      destination: { properties: { resourceId: `${workerId}/functions/documentUploaded` } },
      filter: { includedEventTypes: ['Microsoft.Storage.BlobCreated', 'Microsoft.Storage.BlobDeleted'],
        subjectBeginsWith: '/blobServices/default/containers/landing/blobs/', isSubjectCaseSensitive: true },
    } } }),
    writeSource: async () => { writes++; return { status: 201, etag: 'observed-etag' }; },
    removeSource: async () => { removals++; return { status: 204 }; },
    readState: async probe => {
      states.push(probe);
      return { durable: { complete: true, matchingInstances: 0 },
        sql: { complete: true, documents: 0, revisions: 0, outbox: 0 }, search: { complete: true, count: 0 } };
    } };
  return { options, counts: () => ({ writes, removals }), states };
}

test('filter denial requires controls, actual Blob acceptance and a full absence window', async () => {
  const f = fixture(), phases = [];
  f.options.positiveControl = async ({ phase }) => { phases.push(phase); return { uploadStatus: 202, scanStatus: 'CLEAN', matchingSearchResults: 1 }; };
  const result = await verifyDocumentFilterDenial(f.options);
  assert.deepEqual(phases, ['before', 'after']);
  assert.equal(result.succeeded, true);
  assert.equal(result.filterLayerAttribution, false);
  assert.ok(result.observedWindowMs >= 1000);
  assert.equal(result.source.etag, 'observed-etag');
  assert.equal(result.sourceCleanupStatus, 204);
  assert.ok(f.states.every(state => state.blobUrl.startsWith('https://pilot.blob.core.windows.net/quarantine/')));
  assert.deepEqual(f.counts(), { writes: 1, removals: 1 });
});

test('broken controls or deployed filters cannot pass an empty-state observation', async () => {
  for (const fault of ['control', 'filter']) {
    const f = fixture();
    if (fault === 'control') f.options.positiveControl = async () => ({ uploadStatus: 202, scanStatus: 'PENDING', matchingSearchResults: 0 });
    else f.options.readFilter = async () => ({ status: 404 });
    await assert.rejects(verifyDocumentFilterDenial(f.options));
    assert.equal(f.counts().writes, 0);
  }
});

test('a late excluded-source observation fails and still removes its actual Blob', async () => {
  const f = fixture(), original = f.options.readState;
  let reads = 0;
  f.options.readState = async probe => {
    const result = await original(probe);
    if (++reads === 3) result.durable.matchingInstances = 1;
    return result;
  };
  await assert.rejects(verifyDocumentFilterDenial(f.options), /started an orchestration/);
  assert.deepEqual(f.counts(), { writes: 1, removals: 1 });
});

test('incomplete reads cannot establish absence and both execution and cleanup failures survive', async () => {
  const f = fixture(), original = f.options.readState;
  let reads = 0;
  f.options.readState = async probe => {
    const result = await original(probe);
    if (++reads > 1) result.sql.complete = false;
    return result;
  };
  f.options.removeSource = async () => { throw new Error('synthetic cleanup failure'); };
  await assert.rejects(verifyDocumentFilterDenial(f.options), error => error instanceof AggregateError
    && error.errors.length === 2 && /directly observed/.test(error.errors[0].message)
    && /synthetic cleanup failure/.test(error.errors[1].message));
});

test('a rejected conditional create cannot delete a pre-existing source', async () => {
  const f = fixture();
  f.options.writeSource = async () => ({ status: 412 });
  await assert.rejects(verifyDocumentFilterDenial(f.options), /PUT did not succeed/);
  assert.equal(f.counts().removals, 0);
});

test('paired callers can bind the same source nonce and invalid nonces fail before side effects', async () => {
  const nonce = '12345678-1234-4234-8234-123456789abc';
  const f = fixture();
  const result = await verifyDocumentFilterDenial({ ...f.options, sourceNonce: nonce });
  assert.equal(result.source.blobName, `tenant/excluded-${nonce}.txt`);
  const invalid = fixture();
  await assert.rejects(verifyDocumentFilterDenial({ ...invalid.options, sourceNonce: '../other' }));
  assert.deepEqual(invalid.counts(), { writes: 0, removals: 0 });
});
