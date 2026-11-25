import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDocumentDuplicateDelivery } from './document-duplicate-delivery.mjs';
import { documentEvent } from './document-app/events.mjs';
import { documentIdentity } from './document-app/repository.mjs';
import { eventReceiptHash } from './document-app/event-receipt-identity.mjs';

function fixture() {
  let time = 0, replayed = false, reads = 0;
  const storageEndpoint = 'https://pilot.blob.core.windows.net/';
  const storageResourceId = '/subscriptions/test/resourceGroups/pilot/providers/Microsoft.Storage/storageAccounts/pilot';
  const event = { id: 'original-event', eventType: 'Microsoft.Storage.BlobCreated', topic: storageResourceId,
    subject: '/blobServices/default/containers/landing/blobs/tenant/file.txt',
    data: { url: `${storageEndpoint}landing/tenant/file.txt`, eTag: 'version1', sequencer: '01' } };
  const parsed = documentEvent(event, { storageEndpoint, storageResourceId, landingContainer: 'landing' });
  const eventSha256 = eventReceiptHash(event), invocationId = '11111111-1111-4111-8111-111111111111';
  const duplicate = { eventSha256, invocationId, processingId: parsed.correlationId, runtimeStatus: 'Completed' };
  const state = { complete: true, documentCount: 1, revisionCount: 2, outboxCount: 2, revisionId: 'r', blobVersion: 'version1', logicalSha256: 'hash' };
  const expected = { storageEndpoint, storageResourceId, tenantId: 'tenant', blobName: 'tenant/file.txt',
    blobVersion: 'version1', revisionId: 'r', documentId: documentIdentity('tenant', event.data.url) };
  const options = { expected, deadline: 1000, now: () => time, sleep: async ms => { time += ms; },
    blobRequest: async path => {
      if (path.includes('/receipts/')) return { status: 200, body: { schemaVersion: 1, eventSha256, event, invocationId: 'original-invocation' } };
      if (path.startsWith('/event-diagnostics?')) return { status: 200,
        bodyText: `<EnumerationResults><Blobs>${replayed ? `<Blob><Name>duplicates/${eventSha256}/${invocationId}.json</Name></Blob>` : ''}</Blobs><NextMarker></NextMarker></EnumerationResults>` };
      return { status: 200, body: duplicate };
    },
    workerRequest: async (path, supplied) => {
      assert.equal(path, '/runtime/webhooks/EventGrid?functionName=documentUploaded');
      assert.equal(supplied.headers['aeg-event-type'], 'Notification');
      assert.deepEqual(supplied.body, [event]); replayed = true; return { status: 202 };
    },
    readLogicalState: async () => { reads++; return { ...state }; },
    readDurableEvidence: async () => ({ directlyObserved: true, runtimeStatus: 'Completed', instanceId: parsed.correlationId }),
    readRawSearch: async () => ({ succeeded: true, directlyObserved: true, documentId: expected.documentId,
      revisionId: expected.revisionId, absent: false, observations: [{ rows: [{ documentId: expected.documentId }] }] }),
  };
  return { options, state, duplicate, counts: () => ({ replayed, reads }) };
}

test('an unchanged genuine envelope must reach the duplicate handler without logical changes', async () => {
  const f = fixture();
  const result = await verifyDocumentDuplicateDelivery(f.options);
  assert.equal(result.succeeded, true);
  assert.equal(result.serviceRetryClaimed, false);
  assert.deepEqual(f.counts(), { replayed: true, reads: 2 });
});

for (const fault of ['corrupt event', 'unrelated execution', 'changed records', 'missing handler receipt']) {
  test(`duplicate acceptance cannot pass with ${fault}`, async () => {
    const f = fixture();
    if (fault === 'corrupt event') {
      const original = f.options.blobRequest;
      f.options.blobRequest = async path => { const value = await original(path); if (path.includes('/receipts/')) value.body.event.data.eTag = 'changed'; return value; };
    } else if (fault === 'unrelated execution') f.duplicate.processingId = 'other';
    else if (fault === 'changed records') {
      let reads = 0; f.options.readLogicalState = async () => ({ ...f.state, outboxCount: ++reads === 1 ? 2 : 3 });
    } else f.options.workerRequest = async () => ({ status: 202 });
    await assert.rejects(verifyDocumentDuplicateDelivery(f.options));
    if (fault === 'corrupt event') assert.equal(f.counts().replayed, false);
  });
}

test('an older captured event cannot replace the committed newer SQL or Search revision', async () => {
  const f = fixture();
  f.options.expected.eventBlobVersion = 'version1';
  f.options.expected.blobVersion = f.state.blobVersion = 'version2';
  f.options.expected.revisionId = f.state.revisionId = 'newer-revision';
  const readDurable = f.options.readDurableEvidence;
  f.options.readDurableEvidence = async probe => {
    assert.equal(probe.blobVersion, 'version1'); return readDurable(probe);
  };
  const result = await verifyDocumentDuplicateDelivery(f.options);
  assert.equal(result.staleEventAfterNewerRevision, true);
  assert.equal(result.eventBlobVersion, 'version1'); assert.equal(result.retainedBlobVersion, 'version2');
  assert.equal(result.after.revisionId, 'newer-revision');
  assert.equal(result.serviceRetryClaimed, false);
});

test('a same-version replay cannot qualify as stale event protection', async () => {
  const f = fixture(); f.options.expected.eventBlobVersion = f.options.expected.blobVersion;
  await assert.rejects(verifyDocumentDuplicateDelivery(f.options), /distinct older source version/);
  assert.equal(f.counts().replayed, false);
});

test('stale replay requires evidence that more than one revision was committed', async () => {
  const f = fixture(); f.options.expected.eventBlobVersion = 'version1';
  f.options.expected.blobVersion = f.state.blobVersion = 'version2'; f.state.revisionCount = 1;
  await assert.rejects(verifyDocumentDuplicateDelivery(f.options), /committed newer revision/);
  assert.equal(f.counts().replayed, false);
});
