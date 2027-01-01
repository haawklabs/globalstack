import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReplayTransport, operationPath } from './arm-replay-transport.mjs';
import { fixedClock, seededRandom } from '../../core/src/world-sources.mjs';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';
import { deploymentPreviews } from '../../azure-control-plane/src/deployment-preview.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const subscriptionId = '00000000-0000-0000-0000-000000000000';
const group = 'preview';
const scope = { subscriptionId, resourceGroupName: group, deploymentName: 'check' };
const path = `/subscriptions/${subscriptionId}/resourceGroups/${group}/providers/Microsoft.Resources/deployments/check`;
const nsg = { type: 'Microsoft.Network/networkSecurityGroups', apiVersion: '2023-09-01',
  location: 'westus2', name: 'first', properties: {}, tags: { stage: 'check' } };
const body = (resources, resultFormat) => ({ properties: {
  mode: 'Incremental', template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources }, whatIfSettings: { resultFormat },
} });

function fixture() {
  const store = new ResourceStore({ clock: fixedClock(1700000000000), random: seededRandom('preview') });
  store.putResourceGroup(subscriptionId, group, { location: 'westus2' });
  return store;
}

const query = '?api-version=2022-09-01';
const groupId = path.split('/providers/')[0];

async function preview(call, input, version = query) {
  const accepted = await call('POST', path + '/whatIf' + version, input);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  const poll = await call('GET', operationPath(accepted.headers.location));
  assert.equal(poll.status, 200);
  return poll.body;
}

test('what-if returns a pollable preview without recording a deployment or writing resources', async () => {
  const store = fixture(), call = createReplayTransport({ store });
  for (const version of ['?api-version=2022-09-01', '?api-version=2025-04-01']) {
    const run = input => preview(call, input, version);
    const caller = await run(body([{ ...nsg, tags: { owner: '[deployer().objectId]' } }]));
    assert.equal(caller.properties.changes[0].after.tags.owner, localIdentity.objectId);
    const full = await run(body([nsg, { ...nsg, name: 'skipped', condition: false }], 'FullResourcePayloads'));
    const id = path.split('/providers/')[0] + '/providers/' + nsg.type + '/first';
    assert.equal(full.status, 'Succeeded');
    assert.equal(full.properties.changes.length, 1);
    assert.equal(full.properties.changes[0].resourceId, id);
    assert.equal(full.properties.changes[0].changeType, 'Create');
    const actual = createReplayTransport({ store: fixture() });
    await actual('PUT', path + version, body([nsg]));
    assert.deepEqual(full.properties.changes[0].after, normalize((await actual('GET', id + '?api-version=' + nsg.apiVersion)).body));
    const input = body([{ ...nsg, tags: { key: "[parameters('key')]" } }]);
    input.properties.template.parameters = { key: { type: 'string', defaultValue: "[format('Db!{0}Aa9', newGuid())]" } };
    assert.match((await run(input)).properties.changes[0].after.tags.key, /^Db![a-f0-9-]{36}Aa9$/);
    const ids = await run(body([nsg], 'ResourceIdOnly'));
    assert.deepEqual(ids.properties.changes, [{ resourceId: id, changeType: 'Create' }]);
    const failed = await run(body([{ ...nsg, name: "[parameters('missing')]" }]));
    assert.equal(failed.status, 'Failed');
    assert.equal(failed.error.code, 'InvalidTemplate');
    assert.equal((await call('GET', path + version)).status, 404);
    assert.equal(store.resources.size, 0);
  }
});

test('preview results are bound to the caller, deployment and resource group lifetime', () => {
  const store = fixture();
  const previews = deploymentPreviews(store, () => ({ fork: store, answer: { body: { properties: { provisioningState: 'Succeeded' } } } }));
  const caller = principal => ({ principal });
  const { id } = previews.start(scope, body([]), caller('owner'));
  assert.equal(previews.read(scope, id, caller('owner')).status, 'Succeeded');
  assert.equal(previews.read(scope, id, caller('other')), null);
  assert.equal(previews.read({ ...scope, deploymentName: 'other' }, id, caller('owner')), null);
  store.deleteResourceGroup(subscriptionId, group);
  store.putResourceGroup(subscriptionId, group, { location: 'westus2' });
  assert.equal(previews.read(scope, id, caller('owner')), null);
});


function normalize({ etag, systemData, properties: { provisioningState, resourceGuid, ...properties }, ...fields }) {
  return JSON.parse(JSON.stringify({ ...fields, properties }, (key, value) =>
    ['etag', 'provisioningState'].includes(key) ? undefined : value));
}

async function deploy(call, input) {
  const result = await call('PUT', path + query, input);
  assert.equal(result.body.properties?.provisioningState, 'Succeeded', JSON.stringify(result.body));
}

const storage = { name: 'previewstore01', location: '[resourceGroup().location]', type: 'Microsoft.Storage/storageAccounts',
  apiVersion: '2023-05-01', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, tags: { stage: 'dev' } };

test('storage predicts Create, NoChange, Modify and Ignore against real GETs', async () => {
  const store = fixture(), call = createReplayTransport({ store }), equal = createReplayTransport({ store: fixture() });
  const input = body([storage]), id = groupId + '/providers/' + storage.type + '/' + storage.name;
  const read = async () => normalize((await equal('GET', id + '?api-version=' + storage.apiVersion)).body);
  const created = (await preview(call, input)).properties.changes;
  await deploy(equal, input);
  assert.deepEqual(created, [{ resourceId: id, changeType: 'Create', after: await read() }]);
  assert.equal(store.deployments.size, 0);
  await deploy(call, body([storage, nsg]));
  const before = await read();
  const ignored = { resourceId: groupId + '/providers/' + nsg.type + '/' + nsg.name, changeType: 'Ignore' };
  assert.deepEqual((await preview(call, input)).properties.changes, [{ resourceId: id, changeType: 'NoChange', before, after: before }, ignored]);
  assert.deepEqual((await preview(call, body([storage], 'ResourceIdOnly'))).properties.changes, [{ resourceId: id, changeType: 'Deploy' }]);
  const changed = body([{ ...storage, tags: { stage: 'test' }, sku: { name: 'Standard_GRS' } }]);
  const prediction = (await preview(call, changed)).properties.changes;
  await deploy(equal, changed);
  const after = await read();
  assert.deepEqual(prediction, [{ resourceId: id, changeType: 'Modify', before, after, delta: [
    { path: 'tags.stage', propertyChangeType: 'Modify', before: 'dev', after: 'test' },
    { path: 'sku.name', propertyChangeType: 'Modify', before: 'Standard_LRS', after: 'Standard_GRS' },
    { path: 'properties.secondaryLocation', propertyChangeType: 'Create', after: 'westcentralus' },
    { path: 'properties.statusOfSecondary', propertyChangeType: 'Create', after: 'available' },
  ] }, ignored]);
});

test('nested templates, copy, a false condition, runtime reference, child and NSG rule match deployment', async () => {
  const call = createReplayTransport({ store: fixture() }), equal = createReplayTransport({ store: fixture() });
  const parent = "[resourceId('Microsoft.Storage/storageAccounts', 'previewstore01')]";
  const child = { type: storage.type + '/blobServices', name: storage.name + '/default', apiVersion: storage.apiVersion,
    dependsOn: [parent], properties: { isVersioningEnabled: true } };
  const repeated = { ...nsg, name: "[format('nsg{0}', copyIndex())]", copy: { name: 'repeat', count: 2 },
    dependsOn: [parent], tags: { endpoint: `[reference(${parent.slice(1, -1)}).primaryEndpoints.blob]` },
    properties: { securityRules: [{ name: 'AllowHttps', properties: { priority: 100, direction: 'Inbound', access: 'Allow', protocol: 'Tcp',
      sourcePortRange: '*', destinationPortRange: '443', sourceAddressPrefix: '*', destinationAddressPrefix: '*' } }] } };
  const nested = { type: 'Microsoft.Resources/deployments', name: 'nested', apiVersion: '2022-09-01',
    properties: { mode: 'Incremental', template: body([repeated, child, { ...nsg, name: 'skipped', condition: false }, storage]).properties.template } };
  const input = body([nested]);
  const predicted = (await preview(call, input)).properties.changes;
  await deploy(equal, input);
  assert.deepEqual(predicted.map(change => change.resourceId.split('/').at(-1)).sort(), ['default', 'nsg0', 'nsg1', storage.name].sort());
  for (const change of predicted) {
    const version = change.resourceId.includes('/networkSecurityGroups/') ? nsg.apiVersion : storage.apiVersion;
    const got = await equal('GET', change.resourceId + '?api-version=' + version);
    assert.equal(got.status, 200);
    assert.deepEqual(change.after, normalize(got.body));
    assert.equal(change.changeType, 'Create');
  }
});

test('a managed disk previews without calling the compute runtime', async () => {
  const compute = { handleSubscriptionRoute: () => false, owns: () => assert.fail('preview used the live compute plane') };
  const call = createReplayTransport({ store: fixture(), compute }), equal = createReplayTransport({ store: fixture() });
  const disk = { type: 'Microsoft.Compute/disks', apiVersion: '2024-03-02', name: 'preview-disk', location: 'westus2',
    properties: { creationData: { createOption: 'Empty' }, diskSizeGB: 32 } };
  const input = body([disk]);
  const result = await preview(call, input);
  assert.equal(result.status, 'Succeeded', JSON.stringify(result.error));
  await deploy(equal, input);
  const [change] = result.properties.changes;
  const got = await equal('GET', change.resourceId + '?api-version=' + disk.apiVersion);
  assert.equal(got.status, 200);
  const { timeCreated, uniqueId, ...rest } = got.body.properties;
  assert.deepEqual(change.after, normalize({ ...got.body, properties: rest }));
  assert.equal(change.changeType, 'Create');
  const vm = { ...disk, type: 'Microsoft.Compute/virtualMachines', apiVersion: '2024-03-01', properties: {} };
  const refused = await preview(call, body([vm]));
  assert.equal(refused.status, 'Failed');
  assert.match(refused.error.message, /Microsoft.Compute\/virtualMachines.*separate local instance/);
});

test('secure parameters can feed a write-only field but cannot be transformed into tags', async () => {
  const store = fixture(), equalStore = fixture();
  const call = createReplayTransport({ store }), equal = createReplayTransport({ store: equalStore });
  const secret = 'Synthetic-password-A9!';
  const sql = { type: 'Microsoft.Sql/servers', name: 'preview-sql', location: 'westus2', apiVersion: '2023-08-01',
    properties: { administratorLogin: 'previewadmin', administratorLoginPassword: "[parameters('pw')]" } };
  const input = body([sql]);
  input.properties.template.parameters = { pw: { type: 'secureString' } };
  input.properties.parameters = { pw: { value: secret } };
  const result = await preview(call, input);
  assert.equal(result.status, 'Succeeded', JSON.stringify(result.error));
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.ok(!Object.hasOwn(result.properties.changes[0].after.properties, 'administratorLoginPassword'));
  await deploy(equal, input);
  const got = await equal('GET', result.properties.changes[0].resourceId + '?api-version=' + sql.apiVersion);
  assert.equal(got.status, 200);
  assert.deepEqual(result.properties.changes[0].after, normalize(got.body));
  const oldRecord = equalStore.resources.get(result.properties.changes[0].resourceId.toLowerCase());
  equalStore.change(oldRecord, { properties: { ...oldRecord.properties, administratorLoginPassword: secret } });
  const secretReference = { ...nsg, tags: { leaked: "[reference(resourceId('Microsoft.Sql/servers', 'preview-sql')).administratorLoginPassword]" } };
  const referenceFailure = await preview(equal, body([secretReference]));
  assert.equal(referenceFailure.status, 'Failed');
  assert.equal(referenceFailure.error.code, 'InvalidTemplate');
  assert.ok(!JSON.stringify(referenceFailure).includes(secret));
  sql.tags = { leaked: "[base64(parameters('pw'))]" };
  const failed = await preview(call, input);
  assert.equal(failed.status, 'Failed');
  assert.match(failed.error.message, /secure parameter/);
  assert.ok(!JSON.stringify(failed).includes(secret));
});

function snapshot(store) {
  return JSON.stringify({ ...store, ...Object.fromEntries(Object.entries(store).filter(([, value]) => value instanceof Map)
    .map(([key, value]) => [key, [...value]])), clock: store.clock.now() });
}

test('success and failure leave live state, random sequence and activity byte-identical', async () => {
  const store = fixture(), activity = [], activityLog = { record: (...args) => activity.push(args) };
  const call = createReplayTransport({ store, activityLog });
  await deploy(call, body([storage]));
  const route = { ...scope, providerNamespace: 'Microsoft.Storage', typePath: 'storageAccounts/' + storage.name };
  store.holdProvisioning(route, { state: 'Updating', until: store.clock.now() + 10 });
  store.registerAsyncOperation('preview-canary', { providerRoute: route, result: { resource: store.resources.values().next().value } });
  store.clock.advance(20);
  const state = () => JSON.stringify({ ...JSON.parse(snapshot(store)), calls: null });
  const onResourcePut = () => assert.fail('preview invoked a live callback');
  const checked = createReplayTransport({ store, activityLog, onResourcePut });
  await checked('GET', groupId + query);
  // The requests themselves stay in the record of calls and in the activity log.
  const calls = store.calls.length, records = activity.length, before = state();
  assert.equal((await preview(checked, body([{ ...storage, name: 'previewstore02' }]))).status, 'Succeeded');
  assert.equal(state(), before);
  const encoded = await checked('POST', path + '/%77hatIf' + query, body([storage]));
  assert.equal(encoded.status, 202);
  assert.equal((await checked('GET', operationPath(encoded.headers.location))).body.status, 'Succeeded');
  assert.equal(state(), before);
  const failed = await preview(checked, body([{ ...storage, name: 'previewstore02' }, { ...storage, name: 'BAD!' }]));
  assert.equal(failed.status, 'Failed');
  assert.match(failed.error.message, /validate/);
  assert.equal(state(), before);
  assert.equal(activity.length, records + 6);
  assert.equal(store.calls.length, calls + 6);
  const equal = fixture();
  await deploy(createReplayTransport({ store: equal }), body([storage]));
  assert.equal(store.random.uuid(), equal.random.uuid());
});

test('Complete, invalid format and oversized copied state fail readably', async () => {
  const store = fixture(), call = createReplayTransport({ store });
  const complete = body([]);
  complete.properties.mode = 'Complete';
  assert.match((await preview(call, complete)).error.message, /Use Incremental/);
  assert.match((await preview(call, body([], 'unknown'))).error.message, /ResourceIdOnly/);
  for (let i = 0; i < 16384; i += 1) store.resourceGroups.set('other' + i, { id: 'other' + i });
  const result = await preview(call, body([nsg]));
  assert.equal(result.status, 'Failed');
  assert.match(result.error.message, /smaller local instance/);
});

test('oversized full results suggest IDs only, which still predicts the change', async () => {
  const store = fixture(), call = createReplayTransport({ store });
  for (let index = 0; index < 2400; index += 1) {
    const id = groupId + '/providers/' + nsg.type + '/unrelated-' + index;
    store.resources.set(id.toLowerCase(), { id, type: nsg.type, name: 'unrelated-' + index });
  }
  const full = await preview(call, body([storage]));
  assert.equal(full.status, 'Failed');
  assert.match(full.error.message, /256 KiB.*ResourceIdOnly/);
  const ids = await preview(call, body([storage], 'ResourceIdOnly'));
  assert.deepEqual(ids.properties.changes, [{ resourceId: groupId + '/providers/' + storage.type + '/' + storage.name, changeType: 'Create' }]);
});

test('result cache refuses overflow and admits requests after expiry', () => {
  const store = fixture();
  const previews = deploymentPreviews(store, () => ({ fork: store, answer: { body: { properties: { provisioningState: 'Succeeded' } } } }));
  const initial = previews.start(scope, body([])).id;
  for (let count = 1; count < 128; count += 1) assert.equal(previews.start(scope, body([])).status, 202);
  assert.equal(previews.start(scope, body([])).status, 429);
  store.clock.advance(300000);
  assert.equal(previews.read(scope, initial), null);
  assert.equal(previews.start(scope, body([])).status, 202);
});
