import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { validateStorageSystemSubscription } from '../../core/src/event-grid-storage-contract.mjs';
import { StorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';
import { createFlowRecorder } from '../../azure-data-plane/src/flow-recorder.mjs';
import { StorageEventDelivery } from '../../azure-data-plane/src/storage-event-delivery.mjs';

const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/deadletter-test';
const accountId = `${group}/providers/Microsoft.Storage/storageAccounts/deadletters`;
const containerId = `${accountId}/blobServices/default/containers/failed-events`;
const topicId = `${group}/providers/Microsoft.EventGrid/systemTopics/document-events`;
const subscriptionId = `${topicId}/eventSubscriptions/document-revisions`;
const principal = '11111111-1111-4111-8111-111111111111';
const put = (store, id, type, properties, extra = {}) => store.resources.set(id.toLowerCase(), { id, name: id.split('/').at(-1), type, properties, ...extra });

function fixture(flow = null) {
  const store = new ResourceStore(), storageRouter = new StorageDataPlaneRouter({ store });
  let now = Date.parse('2026-11-08T10:00:00Z');
  storageRouter.registerStorageAccount({ accountName: 'deadletters', accountKey: Buffer.alloc(32).toString('base64'), resourceId: accountId });
  storageRouter.registerContainer({ accountName: 'deadletters', containerName: 'failed-events' });
  put(store, accountId, 'Microsoft.Storage/storageAccounts', {});
  put(store, containerId, 'Microsoft.Storage/storageAccounts/blobServices/containers', {});
  put(store, topicId, 'Microsoft.EventGrid/systemTopics', { source: accountId, topicType: 'Microsoft.Storage.StorageAccounts' }, { identity: { principalId: principal } });
  const deadLetterWithResourceIdentity = { identity: { type: 'SystemAssigned' }, deadLetterDestination: {
    endpointType: 'StorageBlob', properties: { resourceId: accountId, blobContainerName: 'failed-events' } } };
  const properties = { eventDeliverySchema: 'EventGridSchema',
    destination: { endpointType: 'StorageQueue', properties: { resourceId: accountId, queueName: 'missing-queue' } },
    deliveryWithResourceIdentity: { identity: { type: 'SystemAssigned' }, destination: {
      endpointType: 'StorageQueue', properties: { resourceId: accountId, queueName: 'missing-queue' } } },
    deadLetterWithResourceIdentity, retryPolicy: { maxDeliveryAttempts: 1, eventTimeToLiveInMinutes: 30 } };
  put(store, subscriptionId, 'Microsoft.EventGrid/systemTopics/eventSubscriptions', properties);
  const roleId = `${accountId}/providers/Microsoft.Authorization/roleAssignments/22222222-2222-4222-8222-222222222222`;
  const grant = () => put(store, roleId, 'Microsoft.Authorization/roleAssignments', { principalId: principal, scope: accountId,
    roleDefinitionId: '/subscriptions/00000000-0000-0000-0000-000000000000/providers/Microsoft.Authorization/roleDefinitions/ba92f5b4-2d11-453d-a403-e96b0029c9fe' });
  const delivery = new StorageEventDelivery({ store, storageRouter, flow, now: () => now, schedule: () => 1, cancel: () => {} });
  const publish = () => delivery.publish({ account: storageRouter.account('deadletters'),
    blob: { containerName: 'landing', blobName: 'file.txt', etag: '"etag"', body: Buffer.from('test'), contentType: 'text/plain' },
    api: 'PutBlob', requestId: 'synthetic-request' });
  const advance = ms => { now += ms; delivery.drain(); };
  return { store, storageRouter, delivery, properties, roleId, grant, publish, advance };
}

test('identity-based Storage Blob dead-letter shape is accepted with a real container and Function destination', () => {
  const f = fixture();
  const site = `${group}/providers/Microsoft.Web/sites/worker`;
  const fn = `${site}/functions/documentUploaded`;
  put(f.store, site, 'Microsoft.Web/sites', {});
  const body = { properties: { ...f.properties, destination: { endpointType: 'AzureFunction', properties: { resourceId: fn } },
    deliveryWithResourceIdentity: undefined } };
  const route = { subscriptionId: '00000000-0000-0000-0000-000000000000', resourceGroupName: 'deadletter-test',
    typePath: 'systemTopics/document-events/eventSubscriptions/document-revisions' };
  const functions = { hasNativeWorker: () => true, hasNativeEventGridFunction: () => true };
  assert.equal(validateStorageSystemSubscription(f.store, route, body, functions), null);
  f.store.resources.delete(containerId.toLowerCase());
  assert.equal(validateStorageSystemSubscription(f.store, route, body, functions)?.status, 400);
});

test('exhausted event becomes a JSON Blob after the documented delay', () => {
  const f = fixture(); f.grant(); f.publish();
  assert.equal(f.delivery.diagnostics.at(-1).state, 'deadletter-pending');
  assert.equal(f.storageRouter.account('deadletters').blobs.size, 0);
  f.advance(299999); assert.equal(f.storageRouter.account('deadletters').blobs.size, 0);
  f.advance(1);
  assert.equal(f.delivery.diagnostics.at(-1).state, 'deadlettered');
  const [key, blob] = [...f.storageRouter.account('deadletters').blobs.entries()][0];
  assert.match(key, /^failed-events\0DOCUMENT-REVISIONS\/2026\/11\/8\/10\/[a-f0-9-]+\.json$/);
  const [event] = JSON.parse(blob.body.toString());
  assert.equal(event.deadLetterReason, 'MaxDeliveryAttemptsExceeded');
  assert.equal(event.deliveryAttempts, 1);
  assert.equal(event.lastDeliveryOutcome, 'DestinationNotFound');
  assert.equal(event.subject, '/blobServices/default/containers/landing/blobs/file.txt');
  assert.equal(f.delivery.deadLetters.size, 0);
});

test('revoked Blob role prevents dead-letter write until access is restored', () => {
  const f = fixture(); f.grant(); f.publish(); f.store.resources.delete(f.roleId.toLowerCase());
  f.advance(300000);
  assert.equal(f.delivery.diagnostics.at(-1).state, 'deadletter-retrying');
  assert.equal(f.delivery.diagnostics.at(-1).reason, 'AuthorizationFailed');
  assert.equal(f.storageRouter.account('deadletters').blobs.size, 0);
  f.grant(); f.advance(10000);
  assert.equal(f.delivery.diagnostics.at(-1).state, 'deadlettered');
  assert.equal(f.storageRouter.account('deadletters').blobs.size, 1);
});

for (const [status, delay] of [[401, 300000], [404, 300000], [408, 120000], [503, 30000], [500, 10000]]) {
  test(`Function HTTP ${status} honors the documented retry minimum`, async () => {
    const f = fixture(), site = `${group}/providers/Microsoft.Web/sites/worker`;
    put(f.store, site, 'Microsoft.Web/sites', {});
    f.properties.destination = { endpointType: 'AzureFunction', properties: { resourceId: `${site}/functions/documentUploaded` } };
    f.properties.retryPolicy.maxDeliveryAttempts = 3;
    let calls = 0;
    f.delivery.functionsRouter = { hasNativeEventGridFunction: () => true,
      deliverEventGrid: async () => { calls++; return { status, reason: `NativeEventGridHttp${status}` }; } };
    f.publish();await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    f.advance(delay - 1);await new Promise(resolve => setImmediate(resolve));assert.equal(calls, 1);
    f.advance(1);await new Promise(resolve => setImmediate(resolve));assert.equal(calls, 2);
    f.delivery.dispose();
  });
}

for (const [status, outcome] of [[400, 'BadRequest'], [403, 'Forbidden'], [413, 'PayloadTooLarge']]) {
  test(`Function HTTP ${status} schedules dead-lettering without another delivery`, async () => {
    const f = fixture(), site = `${group}/providers/Microsoft.Web/sites/worker`;
    put(f.store, site, 'Microsoft.Web/sites', {});f.grant();
    f.properties.destination = { endpointType: 'AzureFunction', properties: { resourceId: `${site}/functions/documentUploaded` } };
    f.properties.retryPolicy.maxDeliveryAttempts = 3;
    f.delivery.functionsRouter = { hasNativeEventGridFunction: () => true,
      deliverEventGrid: async () => ({ status, reason: `NativeEventGridHttp${status}` }) };
    f.publish();await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.delivery.pending.size, 0);assert.equal(f.delivery.deadLetters.size, 1);
    const lastAttempt = [...f.delivery.deadLetters.values()][0].item.lastAttemptAt;
    f.advance(300000);
    const blob = [...f.storageRouter.account('deadletters').blobs.values()][0];
    const [event] = JSON.parse(blob.body.toString());
    assert.equal(event.deliveryAttempts, 1);assert.equal(event.lastDeliveryOutcome, outcome);
    assert.equal(Date.parse(event.lastDeliveryAttemptTime), lastAttempt);
    assert.notEqual(event.lastDeliveryAttemptTime, f.delivery.diagnostics.at(-1).at);
    f.delivery.dispose();
  });
}

test('deliveries of a system topic to a function are recorded, and covered only between deployed ones', async () => {
  const flow = createFlowRecorder(), f = fixture(flow), site = `${group}/providers/Microsoft.Web/sites/worker`;
  const covers = (source, target) => flow.coveredFrom(source, target) < Infinity;
  put(f.store, site, 'Microsoft.Web/sites', {});
  f.properties.destination = { endpointType: 'AzureFunction', properties: { resourceId: `${site}/functions/documentUploaded` } };
  f.properties.retryPolicy.maxDeliveryAttempts = 2;
  for (const id of [topicId, site, accountId]) f.delivery.cover(id, f.store.resources.get(id.toLowerCase()));
  const results = [{ reason: 'NativeEventGridUnavailable' }, { status: 200 }];
  f.delivery.functionsRouter = { hasNativeEventGridFunction: () => true, deliverEventGrid: async () => results.shift() };
  f.publish(); await new Promise(resolve => setImmediate(resolve));
  f.advance(600000); await new Promise(resolve => setImmediate(resolve));
  const topic = 'document-events.eventgrid.azure.net', worker = 'worker.azurewebsites.net';
  assert.deepEqual(flow.list().map(hop => [hop.from, hop.to, hop.status]), [[topic, worker, 0], [topic, worker, 200]]);
  assert.deepEqual([[topic, worker], ['document-events.westus2-1.eventgrid.azure.net', worker], ['other.eventgrid.azure.net', worker], [topic, 'other.azurewebsites.net'], [topic, 'deadletters.queue.core.windows.net']]
    .map(pair => covers(...pair)), [true, false, false, false, false]);
  f.delivery.cover(site);
  assert.equal(covers(topic, worker), false);
  f.delivery.dispose();
});

test('a custom Blob write grant authorizes dead-letter delivery at the container only', () => {
  const f = fixture();
  const subscription = group.split('/').slice(0, 3).join('/');
  const roleDefinitionId = `${subscription}/providers/Microsoft.Authorization/roleDefinitions/33333333-3333-4333-8333-333333333333`;
  put(f.store, roleDefinitionId, 'Microsoft.Authorization/roleDefinitions', { assignableScopes: [group], permissions: [{
    dataActions: ['Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write'],
  }] });
  put(f.store, f.roleId, 'Microsoft.Authorization/roleAssignments', { principalId: principal, roleDefinitionId, scope: containerId + '-other' });
  f.publish();
  f.advance(300000);
  assert.equal(f.delivery.diagnostics.at(-1).reason, 'AuthorizationFailed');
  assert.equal(f.storageRouter.account('deadletters').blobs.size, 0);
  put(f.store, f.roleId, 'Microsoft.Authorization/roleAssignments', { principalId: principal, roleDefinitionId, scope: containerId });
  f.advance(10000);
  assert.equal(f.delivery.diagnostics.at(-1).state, 'deadlettered');
  assert.equal(f.storageRouter.account('deadletters').blobs.size, 1);
  f.delivery.dispose();
});
