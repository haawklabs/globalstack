import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { standardEventHubWrite } from '../../azure-control-plane/src/event-hub-write.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const malformed = [null, [], 'hub', 5, true, { properties: 'abc' }, { properties: [8] }, { properties: 8 }, { properties: true }];

test('a Standard event hub write with a malformed body is a deserialization error', () => {
  for (const body of malformed) {
    const result = standardEventHubWrite(body);
    assert.equal(result.status, 400, JSON.stringify(body));
    assert.equal(result.body.error.code, 'RequestJsonDeserializationFailure', JSON.stringify(body));
  }
  assert.deepEqual(standardEventHubWrite({ properties: null }).body.properties, { partitionCount: 4, messageRetentionInDays: 7 });
  assert.deepEqual(standardEventHubWrite({}).body.properties, { partitionCount: 4, messageRetentionInDays: 7 });
  assert.deepEqual(standardEventHubWrite({ properties: { partitionCount: 2 } }).body.properties, { partitionCount: 2, messageRetentionInDays: 7 });
});

test('a Standard event hub PUT with a malformed body returns 400 and stores nothing', async t => {
  const store = new ResourceStore();
  store.putResourceGroup(store.subscriptionId, 'hubs', { location: 'westus2' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const namespace = `/subscriptions/${store.subscriptionId}/resourceGroups/hubs/providers/Microsoft.EventHub/namespaces/shape-namespace`;
  const call = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=2024-01-01`, {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await call('PUT', namespace, { location: 'westus2', sku: { name: 'Standard' } })).status, 201);
  for (const body of [null, [], { properties: 'abc' }, { properties: [8] }, { properties: 8 }, { properties: true }]) {
    const result = await call('PUT', `${namespace}/eventhubs/broken`, body);
    assert.equal(result.status, 400, JSON.stringify(body));
    assert.equal(result.body.error.code, 'RequestJsonDeserializationFailure', JSON.stringify(body));
  }
  assert.equal((await call('GET', `${namespace}/eventhubs/broken`)).status, 404);
  const created = await call('PUT', `${namespace}/eventhubs/steady`, { properties: { partitionCount: 2 } });
  assert.ok(created.status < 300, JSON.stringify(created.body));
  assert.equal(created.body.properties.partitionCount, 2);
});

test('namespace PATCH changes capacity and retains the SKU name', async () => {
  const call = createReplayTransport(), location = 'northeurope';
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/hubs';
  const path = group + '/providers/Microsoft.EventHub/namespaces/shape-namespace?api-version=2024-01-01';
  await call('PUT', group + '?api-version=2022-09-01', { location });
  const sku = { capacity: 1, name: 'Standard', tier: 'Standard' };
  await call('PUT', path, { location, sku: { ...sku, capacity: 2 }, tags: { old: 'tag' } });
  await call('GET', path);
  assert.equal((await call('GET', path)).body.properties.provisioningState, 'Succeeded');
  const properties = { disableLocalAuth: false, isAutoInflateEnabled: true, maximumThroughputUnits: 8,
    minimumTlsVersion: '1.2', publicNetworkAccess: 'Enabled' };
  const body = { identity: { type: 'None', userAssignedIdentities: null }, location, properties, sku, tags: {} };
  assert.equal((await call('PATCH', path, body)).status, 200);
  const updated = (await call('GET', path)).body;
  assert.deepEqual(updated.sku, sku);
  assert.deepEqual(updated.identity, body.identity);
  assert.deepEqual(updated.tags, {});
  for (const [key, value] of Object.entries(properties)) assert.equal(updated.properties[key], value);
  assert.equal((await call('PATCH', path, { sku: { capacity: 2 } })).status, 200);
  const before = (await call('GET', path)).body;
  assert.deepEqual(before.sku, { ...sku, capacity: 2 });
  assert.equal((await call('PATCH', path, { sku: { name: 'Premium' }, tags: { changed: 'yes' } })).status, 501);
  assert.deepEqual((await call('GET', path)).body, before);
  const plain = path.replace('shape-namespace', 'plain-namespace');
  await call('PUT', plain, { location });
  await call('GET', plain);
  assert.equal((await call('GET', plain)).body.properties.provisioningState, 'Succeeded');
  assert.equal((await call('PATCH', plain, { sku: { capacity: 2 } })).status, 200);
  const unnamed = path.replace('shape-namespace', 'unnamed-namespace');
  await call('PUT', unnamed, { location, sku: { name: null } });
  await call('GET', unnamed);
  assert.equal((await call('GET', unnamed)).body.properties.provisioningState, 'Succeeded');
  assert.equal((await call('PATCH', unnamed, { sku: { name: null }, tags: { team: 'ops' } })).status, 200);
});

test('event hub rules retain rights and return keys scoped to the hub', async () => {
  const send = createReplayTransport(), location = 'northeurope';
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/hubs';
  await send('PUT', group + '?api-version=2022-09-01', { location });
  const namespace = group + '/providers/Microsoft.EventHub/namespaces/ingest01';
  const call = (method, path, body) => send(method, namespace + path + '?api-version=2024-01-01', body);
  const hub = '/eventhubs/readings', rules = hub + '/authorizationRules', rule = rules + '/integration';
  const put = rights => call('PUT', rule, { properties: { rights } });
  await call('PUT', '', { location, sku: { name: 'Standard', tier: 'Standard' } });
  await call('PUT', hub, { properties: { partitionCount: 4 } });
  await put(['Send']);
  assert.deepEqual((await call('GET', rule)).body.properties.rights, ['Send']);
  await put(['Send', 'Listen']);
  for (const rights of [['Manage'], ['Read'], [], 'Send']) assert.equal((await put(rights)).status, 400);
  const [listed] = (await call('GET', rules)).body.value;
  assert.equal(listed.name, 'integration');
  assert.deepEqual(listed.properties.rights, ['Send', 'Listen']);
  const keys = (await call('POST', rule + '/listKeys')).body;
  assert.notEqual(keys.primaryKey, keys.secondaryKey);
  assert.equal(keys.primaryConnectionString, `Endpoint=sb://ingest01.servicebus.windows.net/;SharedAccessKeyName=integration;SharedAccessKey=${keys.primaryKey};EntityPath=readings`);
  assert.equal((await put(['Manage', 'Listen', 'Send'])).status, 200);
  await call('DELETE', rule);
  assert.equal((await call('GET', rule)).status, 404);
  assert.equal((await call('POST', rule + '/listKeys')).status, 404);
  await call('DELETE', '');
});

test('a publisher receives sender access on a child event hub', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store });
  const group = `/subscriptions/${store.subscriptionId}/resourceGroups/hubs`;
  await call('PUT', group + '?api-version=2022-09-01', { location: 'northeurope' });
  const publisher = "format('id-telemetry-{0}', parameters('suffix'))", ns = "format('ehpublish{0}', parameters('suffix'))";
  const identity = `resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', ${publisher})`;
  const hub = `resourceId('Microsoft.EventHub/namespaces/eventhubs', ${ns}, 'sensor-readings')`;
  const location = "[parameters('location')]", apiVersion = '2024-01-01';
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    parameters: { suffix: { type: 'string', minLength: 8, maxLength: 8 }, location: { type: 'string', defaultValue: 'northeurope' },
      partitions: { type: 'int', minValue: 2, maxValue: 32, defaultValue: 4 } },
    variables: { senderRole: "[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '2b629674-e913-4c01-ae53-ef4638d8f975')]" },
    resources: [
      { type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: `[${publisher}]`, location },
      { type: 'Microsoft.EventHub/namespaces', apiVersion, name: `[${ns}]`, location, sku: { name: 'Standard', tier: 'Standard', capacity: 1 },
        properties: { minimumTlsVersion: '1.2', disableLocalAuth: true } },
      { type: 'Microsoft.EventHub/namespaces/eventhubs', apiVersion, name: `[format('{0}/{1}', ${ns}, 'sensor-readings')]`,
        dependsOn: [`[resourceId('Microsoft.EventHub/namespaces', ${ns})]`], properties: { partitionCount: "[parameters('partitions')]", messageRetentionInDays: 2 } },
      { type: 'Microsoft.Authorization/roleAssignments', apiVersion: '2022-04-01', scope: `[format('Microsoft.EventHub/namespaces/{0}/eventhubs/{1}', ${ns}, 'sensor-readings')]`,
        name: `[guid(${hub}, ${identity}, variables('senderRole'))]`, dependsOn: [`[${identity}]`, `[${hub}]`],
        properties: { roleDefinitionId: "[variables('senderRole')]", principalId: `[reference(${identity}, '2023-01-31').principalId]`, principalType: 'ServicePrincipal' } },
    ], outputs: { identityName: { type: 'string', value: `[${publisher}]` }, eventHubName: { type: 'string', value: 'sensor-readings' },
      partitionCount: { type: 'int', value: `[reference(${hub}, '2024-01-01').partitionCount]` } } };
  const result = await call('PUT', group + '/providers/Microsoft.Resources/deployments/send?api-version=2022-09-01',
    { properties: { mode: 'Incremental', template, parameters: { suffix: { value: 'abcdefgh' } } } });
  assert.equal(result.body.properties.provisioningState, 'Succeeded');
  assert.equal(result.body.properties.outputs.partitionCount.value, 4);
  const assignment = [...store.resources.values()].find(item => item.type === 'Microsoft.Authorization/roleAssignments');
  assert.equal(assignment.properties.scope, group + '/providers/Microsoft.EventHub/namespaces/ehpublishabcdefgh/eventhubs/sensor-readings');
  assert.equal(assignment.properties.principalId, [...store.resources.values()].find(item => item.name === 'id-telemetry-abcdefgh').properties.principalId);
});
