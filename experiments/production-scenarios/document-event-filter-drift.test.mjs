import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDocumentEventFilterDrift } from './document-event-filter-drift.mjs';

function fixture() {
  let clock = 0, prefix = '/blobServices/default/containers/landing/blobs/';
  const actions = [], workerId = '/owned/worker';
  const options = { workerId, wrongPrefix: '/blobServices/default/containers/missing-012345abcdef/blobs/',
    deadline: 10000, restorationDeadline: 20000, windowMs: 1000, now: () => clock, sleep: async ms => { clock += ms; },
    healthyControl: async () => ({ uploadStatus: 202, scanStatus: 'CLEAN', matchingSearchResults: 1 }),
    applyOriginal: async () => { actions.push('unchanged-iac'); prefix = '/blobServices/default/containers/landing/blobs/'; return { succeeded: true }; },
    readFilter: async () => ({ status: 200, body: { id: '/owned/subscription', properties: { provisioningState: 'Succeeded',
      destination: { endpointType: 'AzureFunction', properties: { resourceId: `${workerId}/functions/documentUploaded` } },
      filter: { subjectBeginsWith: prefix, isSubjectCaseSensitive: true, includedEventTypes: ['Microsoft.Storage.BlobCreated', 'Microsoft.Storage.BlobDeleted'] },
      retryPolicy: { maxDeliveryAttempts: 3, eventTimeToLiveInMinutes: 30 } } } }),
    putSubscription: async ({ body }) => { actions.push('resource-put'); assert.equal(body.properties.provisioningState, undefined);
      assert.equal(body.properties.retryPolicy.maxDeliveryAttempts, 3); prefix = body.properties.filter.subjectBeginsWith; return { status: 201 }; },
    uploadSource: async () => ({ status: 202, documentId: '11111111-1111-4111-8111-111111111111', blobUrl: 'https://owned/landing/source' }),
    readAbsence: async () => ({ durable: { complete: true, matchingInstances: 0 }, sql: { complete: true, documents: 0, revisions: 0, outbox: 0 }, search: { complete: true, count: 0 } }) };
  return { options, actions };
}
test('external drift is a direct resource mutation and repair uses unchanged IaC', async () => {
  const f = fixture(), result = await verifyDocumentEventFilterDrift(f.options);
  assert.equal(result.driftObserved, true); assert.equal(result.repairApplied, true);
  assert.deepEqual(f.actions, ['resource-put', 'unchanged-iac']);
});
test('an accepted write without effective drift cannot pass and still repairs configuration', async () => {
  const f = fixture(); f.options.putSubscription = async () => ({ status: 202 });
  await assert.rejects(verifyDocumentEventFilterDrift(f.options), /did not settle/);
  assert.deepEqual(f.actions, ['unchanged-iac']);
});
test('failure evidence and configuration restoration are both mandatory', async () => {
  const f = fixture(); f.options.readAbsence = async () => { throw Error('Observation unavailable'); };
  f.options.applyOriginal = async () => ({ succeeded: false });
  await assert.rejects(verifyDocumentEventFilterDrift(f.options), error => error.code === 'GLOBALSTACK_FILTER_RESTORATION_FAILED');
});
