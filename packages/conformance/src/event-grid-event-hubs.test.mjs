import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { azureSystemTopicTypes } from '../../core/src/event-grid-storage-contract.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { storageExchange } from './support/storage-http.mjs';

const captures = JSON.parse(readFileSync(new URL('../../../fixtures/azure-scenario-captures/event-grid-event-hubs.json', import.meta.url), 'utf8'));
const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/egeh-probe';
const namespace = `${group}/providers/Microsoft.EventHub/namespaces/ehns-probe`;
const hub = `${namespace}/eventhubs/hub1`;
const account = `${group}/providers/Microsoft.Storage/storageAccounts/stprobe`;
const topics = `${group}/providers/Microsoft.EventGrid/systemTopics`;
const tracking = ' <tracking>';

async function fixture(t, sku = 'Basic') {
  const store = new ResourceStore(), runtime = createEmulatorRuntime({ store }), servers = [];
  runtime.storageEventDelivery.schedule = () => 1;
  runtime.storageEventDelivery.cancel = () => {};
  async function listen(server) {
    servers.push(server); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${server.address().port}`;
  }
  t.after(async () => { for (const server of servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } await runtime.dispose(); });
  const arm = await listen(createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource }));
  const blob = await listen(createServer(runtime.storageRouter.blobHandler()));
  const eventHubs = await listen(createServer(runtime.eventHubsRouter.handler()));
  async function call(method, path, body, apiVersion = captures.apiVersion) {
    const response = await fetch(`${arm}${path}?api-version=${apiVersion}`, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  assert.equal((await call('PUT', group, { location: captures.location }, '2022-09-01')).status, 201);
  assert.equal((await call('PUT', namespace, { location: captures.location, sku: { name: sku } }, '2024-01-01')).status, 201);
  assert.equal((await call('PUT', hub, { properties: { partitionCount: 2, messageRetentionInDays: 1 } }, '2024-01-01')).status, 200);
  assert.ok([200, 201, 202].includes((await call('PUT', account, { location: captures.location, kind: 'StorageV2', sku: { name: 'Standard_LRS' } }, '2023-05-01')).status));
  const key = runtime.storageRouter.account('stprobe').accountKey;
  const upload = (path, body) => storageExchange({ account: 'stprobe', key, surface: 'blob', origin: blob, method: 'PUT', path, body,
    headers: path.includes('restype=container') ? {} : { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'text/plain', 'x-ms-client-request-id': 'egeh-client' } });
  const hubEvents = async partitionId => (await (await fetch(`${eventHubs}/_globalstack/event-hubs/namespaces/ehns-probe/eventhubs/hub1/events?partitionId=${partitionId}`)).json()).value;
  return { store, runtime, call, upload, hubEvents };
}

const picked = (body, keys) => Object.fromEntries(keys.map(key => [key, body[key]]));

test('Event Hubs system topic and Event Hub subscription requests replay the Azure captures', async t => {
  const { call } = await fixture(t);
  const counts = {};
  for (const step of captures.steps) {
    if (step.replay === 'skip') { assert.ok(step.reason, step.label); continue; }
    counts[step.replay] = (counts[step.replay] ?? 0) + 1;
    const local = await call(step.method, step.path, step.request);
    if (step.replay === 'status') {
      // Azure deletes asynchronously (202); the local delete completes in the request.
      assert.equal(local.status, step.status === 202 ? 200 : step.status, step.label);
      continue;
    }
    if (step.replay === 'async') {
      assert.equal(step.operation.status, 'Failed', step.label);
      assert.equal(local.body.error.code, step.operation.error.code, step.label);
      const message = step.operation.error.message.replace(tracking, '');
      assert.ok(message.includes(local.body.error.message), `${step.label}: ${local.body.error.message}`);
      continue;
    }
    if (step.status >= 400) {
      assert.deepEqual(local, { status: step.status, body: step.response }, step.label);
      continue;
    }
    // A new topic answers 201 locally where Azure answers 200.
    assert.ok(local.status === step.status || step.method === 'PUT' && local.status === 201, `${step.label}: ${local.status}`);
    assert.deepEqual(picked(local.body, ['id', 'name', 'type']), picked(step.response, ['id', 'name', 'type']), step.label);
    const expected = { ...step.response.properties };
    delete expected.metricResourceId; delete expected.labels;
    if (step.replay === 'shape') expected.provisioningState = 'Succeeded';
    assert.deepEqual(picked(local.body.properties, Object.keys(expected)), expected, step.label);
  }
  assert.deepEqual(counts, { exact: 12, shape: 2, async: 2, status: 5 });
});

test('the topic type list is the captured Azure topicTypes list', () => {
  assert.deepEqual([...azureSystemTopicTypes].sort(), captures.topicTypes.map(name => name.toLowerCase()).sort());
});

test('a Storage BlobCreated event reaches the event hub in the captured Event Grid shape', async t => {
  const { call, upload, hubEvents, runtime } = await fixture(t);
  assert.equal((await call('PUT', `${topics}/st-storage`, { location: captures.location, properties: { source: account, topicType: 'Microsoft.Storage.StorageAccounts' } })).status, 201);
  const subscription = captures.steps.find(step => step.label === 'sub-put-storage-eh');
  assert.equal((await call('PUT', subscription.path, subscription.request)).status, 201);
  assert.equal((await upload('/probe?restype=container', '')).status, 201);
  const written = await upload('/probe/dir/file.txt', 'hello-egeh');
  assert.equal(written.status, 201);
  assert.deepEqual(await hubEvents('1'), []);
  const [delivered] = await hubEvents('0');
  assert.equal(delivered.partitionKey, null);
  const captured = captures.delivery;
  assert.equal(delivered.body.length, 1);
  const [event] = delivered.body, [expected] = captured.body;
  assert.deepEqual(Object.keys(event).sort(), Object.keys(expected).sort());
  assert.deepEqual(Object.keys(event.data).sort(), Object.keys(expected.data).sort());
  for (const field of ['subject', 'eventType', 'dataVersion', 'metadataVersion']) assert.equal(event[field], expected[field]);
  assert.equal(event.topic, account);
  for (const field of ['api', 'contentType', 'contentLength', 'blobType', 'accessTier', 'url']) assert.equal(event.data[field], expected.data[field], field);
  assert.equal(event.data.eTag, written.headers.etag.replaceAll('"', ''));
  assert.match(delivered.properties['aeg-output-event-id'], /^[0-9a-f-]{36}$/);
  assert.notEqual(delivered.properties['aeg-output-event-id'], event.id);
  assert.deepEqual({ ...delivered.properties, 'aeg-output-event-id': '<guid>' }, captured.properties);
  assert.equal(runtime.storageEventDelivery.diagnostics.at(-1).state, 'delivered');
});

test('a deleted event hub leaves the event pending for retry instead of delivering it', async t => {
  const { call, upload, runtime } = await fixture(t);
  await call('PUT', `${topics}/st-storage`, { location: captures.location, properties: { source: account, topicType: 'Microsoft.Storage.StorageAccounts' } });
  const subscription = captures.steps.find(step => step.label === 'sub-put-storage-eh');
  assert.equal((await call('PUT', subscription.path, subscription.request)).status, 201);
  assert.equal((await call('DELETE', hub, undefined, '2024-01-01')).status, 200);
  await upload('/probe?restype=container', '');
  await upload('/probe/missing.txt', 'x');
  const last = runtime.storageEventDelivery.diagnostics.at(-1);
  assert.deepEqual([last.state, last.reason], ['retrying', 'DestinationNotFound']);
});

test('an Event Hubs system topic subscription is accepted; capture events are not emitted locally', async t => {
  const { call, runtime } = await fixture(t);
  const topic = captures.steps.find(step => step.label === 'topic-put-lower');
  assert.equal((await call('PUT', topic.path, topic.request)).status, 201);
  const subscription = captures.steps.find(step => step.label === 'sub-put-eh');
  const created = await call('PUT', subscription.path, subscription.request);
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.properties.filter.includedEventTypes, ['Microsoft.EventHub.CaptureFileCreated']);
  assert.equal(runtime.storageEventDelivery.pending.size, 0);
});

test('unsupported shapes answer 501 naming what is not emulated', async t => {
  const { call, store } = await fixture(t);
  const notEmulated = await call('PUT', `${topics}/st-sb`, { location: captures.location,
    properties: { source: `${group}/providers/Microsoft.ServiceBus/namespaces/sb-probe`, topicType: 'Microsoft.ServiceBus.Namespaces' } });
  assert.equal(notEmulated.status, 501);
  assert.equal(notEmulated.body.error.code, 'GlobalStackSystemTopicTypeNotEmulated');
  assert.match(notEmulated.body.error.message, /properties\.topicType Microsoft\.ServiceBus\.Namespaces/);

  const topicPath = `${topics}/st-eh`;
  const topic = await call('PUT', topicPath, { location: captures.location, identity: { type: 'SystemAssigned' },
    properties: { source: namespace, topicType: 'Microsoft.EventHub.Namespaces' } });
  assert.equal(topic.status, 201);
  const batching = await call('PUT', `${topicPath}/eventSubscriptions/batched`, { properties: {
    destination: { endpointType: 'EventHub', properties: { resourceId: hub, deliveryAttributeMappings: [] } } } });
  assert.equal(batching.status, 501);
  assert.match(batching.body.error.message, /deliveryAttributeMappings/);

  const identityBody = { properties: { deliveryWithResourceIdentity: { identity: { type: 'SystemAssigned' },
    destination: { endpointType: 'EventHub', properties: { resourceId: hub } } } } };
  assert.equal((await call('PUT', `${topicPath}/eventSubscriptions/by-identity`, identityBody)).status, 409);
  store.putResource({ subscriptionId: '00000000-0000-0000-0000-000000000000', resourceGroupName: 'egeh-probe', providerNamespace: 'Microsoft.Authorization',
    typePath: 'roleAssignments/11111111-2222-4333-8444-555555555555', scopeId: hub, apiVersion: '2022-04-01',
    capability: { primaryModes: ['metadata'] },
    body: { properties: { principalId: topic.body.identity.principalId, scope: hub,
      roleDefinitionId: '/subscriptions/00000000-0000-0000-0000-000000000000/providers/Microsoft.Authorization/roleDefinitions/2b629674-e913-4c01-ae53-ef4638d8f975' } } });
  const authorized = await call('PUT', `${topicPath}/eventSubscriptions/by-identity`, identityBody);
  assert.equal(authorized.status, 501);
  assert.match(authorized.body.error.message, /Identity-based delivery to Event Hub/);
});

test('each new event hub starts with its own default consumer group', async t => {
  const { call } = await fixture(t, 'Standard');
  const request = (method, path, properties) => call(method, path, properties && { properties }, '2024-01-01');
  const groups = `${hub}/consumerGroups`;
  const names = async () => (await request('GET', groups)).body.value.map(group => group.name).sort();
  assert.deepEqual(await names(), ['$Default']);
  assert.equal((await request('GET', `${groups}/$Default`)).status, 200);
  assert.equal((await request('PUT', `${groups}/audit`, { userMetadata: 'first' })).status, 200);
  assert.equal((await request('PUT', hub, { partitionCount: 2 })).status, 200);
  assert.deepEqual(await names(), ['$Default', 'audit']);
  assert.equal((await request('DELETE', hub)).status, 200);
  assert.equal((await request('PUT', hub, { partitionCount: 2 })).status, 200);
  assert.deepEqual(await names(), ['$Default']);
});
