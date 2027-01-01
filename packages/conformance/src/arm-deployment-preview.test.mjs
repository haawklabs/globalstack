import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createReplayTransport as replay, operationPath } from './arm-replay-transport.mjs';
import { fixedClock, seededRandom } from '../../core/src/world-sources.mjs';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';
import { deploymentPreviews } from '../../azure-control-plane/src/deployment-preview.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const subscriptionId = '00000000-0000-0000-0000-000000000000';
const group = 'preview';
const groupId = `/subscriptions/${subscriptionId}/resourceGroups/${group}`;
const scope = { subscriptionId, resourceGroupName: group, deploymentName: 'check' };
const path = groupId + '/providers/Microsoft.Resources/deployments/check';
const nsg = { type: 'Microsoft.Network/networkSecurityGroups', apiVersion: '2023-09-01',
  location: 'westus2', name: 'first', properties: {}, tags: { stage: 'check' } };
const body = (resources, resultFormat) => ({ properties: {
  mode: 'Incremental', template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources }, whatIfSettings: { resultFormat },
} });

function fixture(options) {
  const store = new ResourceStore({ clock: fixedClock(1700000000000), random: seededRandom('preview'), ...options });
  store.putResourceGroup(subscriptionId, group, { location: 'westus2' });
  return store;
}

const query = '?api-version=2022-09-01';
const complete = body([]);
complete.properties.mode = 'Complete';
function resourceId({ type, name }) {
  const [provider, ...types] = type.split('/'), names = name.split('/');
  return groupId + '/providers/' + provider + types.map((part, index) => '/' + part + '/' + names[index]).join('');
}
const transport = (store = fixture(), options) => replay({ store, ...options });

async function getResource(call, id, version) {
  const result = await call('GET', id + '?api-version=' + version);
  assert.equal(result.status, 200);
  return result.body;
}

function syntheticPreview(store, before, after) {
  const original = store.forkForPreview(), fork = store.forkForPreview();
  if (before) original.resources.set(before.id.toLowerCase(), before);
  if (after) fork.resources.set(after.id.toLowerCase(), after);
  const response = resource => resource ? { status: 200, body: resource } : null;
  return deploymentPreviews(store, () => ({ fork, before: original, readBefore: () => response(before), readAfter: () => response(after),
    answer: { body: { properties: { provisioningState: 'Succeeded', outputResources: after ? [after] : [] } } } }));
}

const syntheticPoll = async (previews, format) => previews.read(scope, (await previews.start(scope, body([], format))).id);

async function pollPreview(call, accepted) {
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  const poll = await call('GET', operationPath(accepted.headers.location));
  assert.equal(poll.status, 200);
  return poll.body;
}

async function preview(call, input, version = query) {
  return pollPreview(call, await call('POST', path + '/whatIf' + version, input));
}

const changesFor = async (...request) => (await preview(...request)).properties.changes;
const read = async (call, resource) => normalize(await getResource(call, resourceId(resource), resource.apiVersion));

async function applyPreview(call, input, target = call) {
  const result = await preview(call, input);
  assert.equal(result.status, 'Succeeded', JSON.stringify(result.error));
  await deploy(target, input);
  return result.properties.changes;
}

async function checkModify(change, call, resource, before) {
  assert.equal(change.changeType, 'Modify');
  if (before) assert.deepEqual(change.before, before);
  assert.deepEqual(change.after, await read(call, resource));
}
test('what-if returns a pollable preview without recording a deployment or writing resources', async () => {
  const store = fixture(), call = transport(store);
  for (const version of ['?api-version=2022-09-01', '?api-version=2025-04-01']) {
    const run = input => preview(call, input, version);
    const caller = await run(body([{ ...nsg, tags: { owner: '[deployer().objectId]' } }]));
    assert.equal(caller.properties.changes[0].after.tags.owner, localIdentity.objectId);
    const full = await run(body([nsg, { ...nsg, name: 'skipped', condition: false }], 'FullResourcePayloads'));
    const actual = transport(), id = resourceId(nsg);
    await deploy(actual, body([nsg]), version);
    assert.equal(full.status, 'Succeeded');
    assert.deepEqual(full.properties.changes, [{ resourceId: id, changeType: 'Create', after: await read(actual, nsg) }]);
    const input = body([{ ...nsg, tags: { key: "[parameters('key')]" } }]);
    input.properties.template.parameters = { key: { type: 'string', defaultValue: "[format('Db!{0}Aa9', newGuid())]" } };
    assert.match((await run(input)).properties.changes[0].after.tags.key, /^Db![a-f0-9-]{36}Aa9$/);
    input.properties.parameters = { key: { value: 'supplied' } };
    assert.equal((await run(input)).properties.changes[0].after.tags.key, 'supplied');
    assert.deepEqual(await changesFor(call, body([nsg], 'ResourceIdOnly'), version), [{ resourceId: id, changeType: 'Create' }]);
    const failed = await run(body([{ ...nsg, name: "[parameters('missing')]" }]));
    assert.deepEqual([failed.status, failed.error.code], ['Failed', 'InvalidTemplate']);
    assert.equal((await call('GET', path + version)).status, 404);
    assert.equal(store.resources.size, 0);
  }
});

async function callerTransport(store = fixture()) {
  const issuer = 'https://login.example.test/preview', tenantId = localIdentity.tenantId;
  const principalId = '00000000-0000-0000-0000-000000000001';
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'preview', alg: 'RS256', use: 'sig' };
  const call = transport(store, { authorization: { trusts: [{ issuer, tenantId, subscriptionIds: [subscriptionId], jwks: { keys: [jwk] } }] } });
  const token = await new SignJWT({ oid: principalId, tid: tenantId }).setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
    .setIssuer(issuer).setAudience('https://management.azure.com/').setIssuedAt().setNotBefore('0s').setExpirationTime('10m').sign(privateKey);
  const roleDefinitionId = `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/b24988ac-6180-42a0-ab88-20f7382dd24c`;
  const assignment = groupId + '/providers/Microsoft.Authorization/roleAssignments/' + principalId + '?api-version=2022-04-01';
  assert.equal((await call('PUT', assignment, { properties: { principalId, roleDefinitionId, principalType: 'ServicePrincipal' } })).status, 201);
  return { call, other: { authorization: `Bearer ${token}` } };
}

test('ARM preview checks the caller and keeps queued and accepted previews across tag updates', async () => {
  const { call, other } = await callerTransport(), start = path + '/whatIf' + query;
  const patch = stage => call('PATCH', groupId + query, { tags: { stage } });
  const requests = [path, path + '2'].map(url => call('POST', url + '/whatIf' + query, body([nsg])));
  const [first, second, patched] = await Promise.all([...requests, patch('queued')]);
  assert.deepEqual([first.status, second.status, patched.status], [202, 202, 200]);
  const checkResults = async () => {
    for (const accepted of [first, second]) assert.equal((await pollPreview(call, accepted)).status, 'Succeeded');
  };
  await checkResults();
  const poll = operationPath(first.headers.location);
  for (const [method, url, input] of [['POST', start, body([])], ['GET', poll, null]]) {
    const refused = await call(method, url, input, other);
    assert.deepEqual([refused.status, refused.body.error?.message], [403, 'Local preview requires owner access.']);
  }
  assert.equal((await call('GET', poll.replace('/check/', '/other/'))).body.error.code, 'OperationNotFound');
  assert.equal((await patch('polled')).status, 200);
  await checkResults();
});

function normalize({ etag, systemData, properties: { provisioningState, resourceGuid, ...properties }, ...fields }) {
  return JSON.parse(JSON.stringify({ ...fields, properties }, (key, value) =>
    ['etag', 'provisioningState'].includes(key) ? undefined : value));
}

async function deploy(call, input, version = query) {
  const result = await call('PUT', path + version, input);
  assert.equal(result.body.properties?.provisioningState, 'Succeeded', JSON.stringify(result.body));
}

const storage = { name: 'previewstore01', location: '[resourceGroup().location]', type: 'Microsoft.Storage/storageAccounts',
  apiVersion: '2023-05-01', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, tags: { stage: 'dev' } };
const blob = { type: storage.type + '/blobServices', name: storage.name + '/default', apiVersion: storage.apiVersion,
  properties: { isVersioningEnabled: true } };

test('storage predicts Create, NoChange, Modify and Ignore against real GETs', async () => {
  const store = fixture(), call = transport(store), equal = transport();
  const input = body([storage]), id = resourceId(storage);
  const created = await applyPreview(call, input, equal);
  assert.deepEqual(created, [{ resourceId: id, changeType: 'Create', after: await read(equal, storage) }]);
  assert.equal(store.deployments.size, 0);
  await deploy(call, body([storage, nsg]));
  const before = await read(equal, storage);
  const ignored = { resourceId: resourceId(nsg), changeType: 'Ignore' };
  assert.deepEqual(await changesFor(call, input), [{ resourceId: id, changeType: 'NoChange', before, after: before }, ignored]);
  assert.deepEqual((await preview(call, body([storage], 'ResourceIdOnly'))).properties.changes, [{ resourceId: id, changeType: 'Deploy' }]);
  const changed = body([{ ...storage, tags: { stage: 'test' }, sku: { name: 'Standard_GRS' } }]);
  const prediction = await applyPreview(call, changed, equal);
  assert.deepEqual(prediction, [{ resourceId: id, changeType: 'Modify', before, after: await read(equal, storage), delta: [
    { path: 'tags.stage', propertyChangeType: 'Modify', before: 'dev', after: 'test' },
    { path: 'sku.name', propertyChangeType: 'Modify', before: 'Standard_LRS', after: 'Standard_GRS' },
    { path: 'properties.secondaryLocation', propertyChangeType: 'Create', after: 'westcentralus' },
    { path: 'properties.statusOfSecondary', propertyChangeType: 'Create', after: 'available' },
  ] }, ignored]);
});

test('nested templates, copy, a false condition, runtime reference, child and NSG rule match deployment', async () => {
  const equal = transport();
  const parent = "[resourceId('Microsoft.Storage/storageAccounts', 'previewstore01')]";
  const child = { ...blob, dependsOn: [parent] };
  const repeated = { ...nsg, name: "[format('nsg{0}', copyIndex())]", copy: { name: 'repeat', count: 2 },
    dependsOn: [parent], tags: { endpoint: `[reference(${parent.slice(1, -1)}).primaryEndpoints.blob]` },
    properties: { securityRules: [{ name: 'AllowHttps', properties: { priority: 100, direction: 'Inbound', access: 'Allow', protocol: 'Tcp',
      sourcePortRange: '*', destinationPortRange: '443', sourceAddressPrefix: '*', destinationAddressPrefix: '*' } }] } };
  const nested = { type: 'Microsoft.Resources/deployments', name: 'nested', apiVersion: '2022-09-01',
    properties: { mode: 'Incremental', template: body([repeated, child, { ...nsg, name: 'skipped', condition: false }, storage]).properties.template } };
  const input = body([nested]);
  const predicted = await applyPreview(transport(), input, equal);
  assert.deepEqual(predicted.map(change => change.resourceId.split('/').at(-1)).sort(), ['default', 'nsg0', 'nsg1', storage.name].sort());
  for (const change of predicted) {
    const version = change.resourceId.includes('/networkSecurityGroups/') ? nsg.apiVersion : storage.apiVersion;
    assert.deepEqual(change.after, normalize(await getResource(equal, change.resourceId, version)));
    assert.equal(change.changeType, 'Create');
  }
  assert.deepEqual((await preview(equal, input)).properties.changes.map(change => change.changeType),
    predicted.map(() => 'NoChange'));
});

test('a managed disk previews without calling the compute runtime', async () => {
  const compute = { handleSubscriptionRoute: () => false, owns: () => assert.fail('preview used the live compute plane') };
  const call = transport(fixture(), { compute }), equal = transport();
  const disk = { type: 'Microsoft.Compute/disks', apiVersion: '2024-03-02', name: 'preview-disk', location: 'westus2',
    properties: { creationData: { createOption: 'Empty' }, diskSizeGB: 32 } };
  const [change] = await applyPreview(call, body([disk]), equal);
  const { properties: { timeCreated, uniqueId, ...properties }, ...got } = await getResource(equal, change.resourceId, disk.apiVersion);
  assert.deepEqual(change.after, normalize({ ...got, properties }));
  assert.equal(change.changeType, 'Create');
  const vm = { ...disk, type: 'Microsoft.Compute/virtualMachines', apiVersion: '2024-03-01', properties: {} };
  const refused = await preview(call, body([vm]));
  assert.equal(refused.status, 'Failed');
  assert.match(refused.error.message, /Microsoft.Compute\/virtualMachines.*separate local instance/);
});

test('secure parameters can feed a write-only field but cannot be transformed into tags', async () => {
  const equalStore = fixture(), call = transport(), equal = transport(equalStore);
  const secret = 'Synthetic-password-A9!';
  const names = ['administratorLoginPassword', 'AdministratorLoginPassword', 'ADMINISTRATORLOGINPASSWORD'];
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
  assert.deepEqual(result.properties.changes[0].after, await read(equal, sql));
  const record = equalStore.resources.get(resourceId(sql).toLowerCase());
  const variants = value => Object.fromEntries(names.map(name => [name, value]));
  equalStore.change(record, { properties: { ...record.properties, ...variants(secret) } });
  const get = await getResource(equal, record.id, sql.apiVersion);
  const allowed = await preview(equal, input);
  assert.equal(allowed.status, 'Succeeded', JSON.stringify(allowed.error));
  const reference = { ...nsg, tags: { leaked: "[reference(resourceId('Microsoft.Sql/servers', 'preview-sql')).administratorLoginPassword]" } };
  const referenceFailure = await preview(equal, body([reference]));
  assert.equal(referenceFailure.error?.code, 'InvalidTemplate');
  sql.tags = { leaked: "[base64(parameters('pw'))]" };
  const transformed = await preview(call, input);
  assert.match(transformed.error.message, /secure parameter/);
  delete sql.tags;
  Object.assign(sql.properties, variants("[parameters('pw')]"));
  const ambiguous = await preview(equal, input);
  assert.deepEqual([referenceFailure, transformed, ambiguous].map(result => result.status), Array(3).fill('Failed'));
  const filter = encodeURIComponent(`eventTimestamp ge '${new Date(Date.now() - 60000).toISOString()}' and resourceGroupName eq '${group}'`);
  const log = await equal('GET', `/subscriptions/${subscriptionId}/providers/Microsoft.Insights/eventtypes/management/values?api-version=2015-04-01&$filter=${filter}`);
  assert.equal(log.status, 200);
  assert.ok(log.body.value.some(event => event.httpRequest.uri.includes('/whatIf')));
  assert.ok(!JSON.stringify([get, allowed, referenceFailure, transformed, ambiguous, log.body, equalStore.calls]).includes(secret));
});

test('preview preserves live state and randomness and records each request', async () => {
  const store = fixture(), activity = [], activityLog = { record: (...args) => activity.push(args) };
  await deploy(transport(store, { activityLog }), body([storage]));
  const route = { ...scope, providerNamespace: 'Microsoft.Storage', typePath: 'storageAccounts/' + storage.name };
  store.holdProvisioning(route, { state: 'Updating', until: store.clock.now() + 10 });
  store.registerAsyncOperation('preview-canary', { providerRoute: route, result: { resource: store.resources.values().next().value } });
  store.clock.advance(20);
  const state = () => JSON.stringify({ ...store, calls: null, clock: store.clock.now() },
    (_key, value) => value instanceof Map ? [...value] : value);
  const onResourcePut = () => assert.fail('preview invoked a live callback');
  const checked = transport(store, { activityLog, onResourcePut });
  await checked('GET', groupId + query);
  // The requests themselves stay in the record of calls and in the activity log.
  const calls = store.calls.length, records = activity.length, before = state();
  const extra = { ...storage, name: 'previewstore02' };
  for (const [route, resources, message] of [
    ['whatIf', [extra]],
    ['%77hatIf', [storage]],
    ['whatIf', [extra, { ...storage, name: 'BAD!' }], /validate/],
  ]) {
    const result = await pollPreview(checked, await checked('POST', path + '/' + route + query, body(resources)));
    assert.equal(result.status, message ? 'Failed' : 'Succeeded');
    if (message) assert.match(result.error.message, message);
    assert.equal(state(), before);
  }
  assert.equal(activity.length, records + 6);
  assert.equal(store.calls.length, calls + 6);
  const equal = fixture();
  await deploy(transport(equal), body([storage]));
  assert.equal(store.random.uuid(), equal.random.uuid());
});

test('Complete, invalid format and oversized copied state fail readably', async () => {
  const store = fixture(), call = transport(store);
  assert.match((await preview(call, complete)).error.message, /Use Incremental/);
  assert.match((await preview(call, body([], 'unknown'))).error.message, /ResourceIdOnly/);
  for (let i = 0; i < 16384; i += 1) store.resourceGroups.set('other' + i, { id: 'other' + i });
  const result = await preview(call, body([nsg]));
  assert.equal(result.status, 'Failed');
  assert.match(result.error.message, /smaller local instance/);
});

test('storage child previews use synthesized GET properties', async () => {
  const call = transport();
  await deploy(call, body([storage]));
  const container = { ...blob, type: blob.type + '/containers', name: blob.name + '/data', properties: {} };
  const before = await read(call, blob);
  const [changed, created] = await applyPreview(call, body([blob, container]));
  await checkModify(changed, call, blob, before);
  assert.equal(created.after.properties.publicAccess, 'None');
  assert.deepEqual(created.after, await read(call, container));
});

test('preview honors deployment storage reservations without spending live capacity', async () => {
  const input = body([nsg]), limitCode = 'GlobalStackStorageLimitExceeded';
  for (const maxRecordBytes of [8000, 100000]) {
    const store = fixture({ maxRecordBytes });
    const call = transport(store), used = store.records.used;
    const result = await preview(call, input);
    assert.equal(store.records.used, used);
    const actual = await call('PUT', path + query, input);
    if (maxRecordBytes === 8000) {
      assert.deepEqual([actual.body.error.code, result.error?.code], [limitCode, limitCode]);
      continue;
    }
    assert.deepEqual([actual.body.properties.provisioningState, result.status], ['Succeeded', 'Succeeded']);
    const release = store.records.reserve(maxRecordBytes - store.records.used - 8000);
    try {
      const reserved = store.records.used;
      assert.equal((await preview(call, input)).error?.code, limitCode);
      assert.equal(store.records.used, reserved);
    } finally {
      release();
    }
  }
});

test('preview can use new and existing identity values', async () => {
  const call = transport();
  const identity = { ...nsg, type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: 'identity' };
  const dependent = { ...nsg, dependsOn: ["[resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', 'identity')]"],
    tags: { principal: "[toLower(reference(resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', 'identity')).principalId)]" } };
  const principal = async () => (await changesFor(call, body([identity, dependent])))
    .find(change => change.resourceId.endsWith('/first')).after.tags.principal;
  assert.match(await principal(), /^[a-f0-9-]{36}$/);
  await deploy(call, body([identity]));
  const existing = await read(call, identity);
  assert.equal(await principal(), existing.properties.principalId.toLowerCase());
});

test('accepted refusals keep their poll result until expiry', async () => {
  const store = fixture();
  const previews = syntheticPreview(store), owner = { principal: 'owner' };
  const start = (input = body([])) => previews.start(scope, input, owner);
  const success = await start(), first = await start(complete);
  for (let count = 2; count < 1024; count++) assert.equal((await start(complete)).status, 202);
  for (const input of [complete, body([])]) assert.equal((await start(input)).status, 429);
  for (const [{ id }, status] of [[first, 'Failed'], [success, 'Succeeded']]) {
    assert.equal(previews.read(scope, id, owner).status, status);
    assert.equal(previews.read(scope, id, { principal: 'other' }), null);
  }
  store.clock.advance(300000);
  assert.equal(previews.read(scope, first.id, owner), null);
  assert.equal((await start()).status, 202);
});

test('subnet attachment changes both linked GETs and removal is reported', async () => {
  const call = transport();
  const nat = { ...nsg, name: 'gateway', type: 'Microsoft.Network/natGateways', sku: { name: 'Standard' } };
  const vnet = { ...nsg, name: 'network', type: 'Microsoft.Network/virtualNetworks',
    properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] } } };
  const second = { ...nsg, name: 'second' };
  await deploy(call, body([nat, vnet, nsg, second]));
  const subnet = { type: vnet.type + '/subnets', name: vnet.name + '/linked', apiVersion: vnet.apiVersion,
    properties: { addressPrefix: '10.0.0.0/24', natGateway: { id: resourceId(nat) }, networkSecurityGroup: { id: resourceId(nsg) } } };
  const move = { ...subnet, properties: { ...subnet.properties, networkSecurityGroup: { id: resourceId(second) } } };
  for (const [update, linked, compareBefore] of [[subnet, [nat, vnet], false], [move, [nsg, second], true]]) {
    const before = compareBefore ? await Promise.all(linked.map(resource => read(call, resource))) : [];
    const changes = await applyPreview(call, body([update]));
    for (const [index, resource] of linked.entries()) {
      await checkModify(changes.find(change => change.resourceId === resourceId(resource)), call, resource, before[index]);
    }
  }
  assert.equal((await read(call, nsg)).properties.subnets, undefined);
  assert.equal((await read(call, second)).properties.subnets.length, 1);
  const remove = body([{ ...vnet, properties: { ...vnet.properties, subnets: [] } }]);
  const subnetId = resourceId(subnet);
  const deleted = (await changesFor(call, remove)).find(change => change.resourceId === subnetId);
  assert.equal(deleted.changeType, 'Delete');
  assert.deepEqual(deleted.before, await read(call, subnet));
  assert.equal(deleted.after, undefined);
  await deploy(call, remove);
  assert.equal((await call('GET', subnetId + '?api-version=' + subnet.apiVersion)).status, 404);
  assert.equal((await read(call, second)).properties.subnets, undefined);
});

test('preview preserves the app revision ledger', async () => {
  const call = transport();
  const environment = { ...nsg, type: 'Microsoft.App/managedEnvironments', name: 'env', apiVersion: '2024-03-01' };
  const environmentId = resourceId(environment);
  const app = { ...environment, type: 'Microsoft.App/containerApps', name: 'app', properties: { environmentId,
    template: { revisionSuffix: 'v2', containers: [{ name: 'app', image: 'example:v1', resources: { cpu: 0.5, memory: '1Gi' } }] } } };
  await deploy(call, body([environment, app]));
  const changed = structuredClone(app);
  changed.properties.template.containers[0].image = 'example:v2';
  assert.equal((await preview(call, body([changed]))).error?.code, 'ContainerAppOperationError');
  assert.equal((await preview(call, body([app]))).status, 'Succeeded');
  changed.properties.template.revisionSuffix = 'v3';
  assert.equal((await preview(call, body([changed]))).status, 'Succeeded');
  changed.properties.template.containers[0].image = 'example:v3';
  await deploy(call, body([changed]));
});

test('preview accepts a poll exactly at the byte limit and refuses one byte more', async () => {
  const store = fixture();
  const resource = { id: resourceId(nsg), name: nsg.name, type: nsg.type, properties: {} };
  const previews = syntheticPreview(store, null, resource);
  resource.tags = { label: '' };
  const room = 256 * 1024 - Buffer.byteLength((await syntheticPoll(previews)).payload);
  resource.tags.label = 'é'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2);
  const exact = await syntheticPoll(previews);
  assert.equal(exact.status, 'Succeeded');
  assert.equal(Buffer.byteLength(exact.payload), 256 * 1024);
  resource.tags.label += 'x';
  assert.equal((await syntheticPoll(previews)).status, 'Failed');
  store.clock.advance(300000);
  resource.tags.label = resource.tags.label.slice(0, -1);
  const first = await previews.start(scope, body([]));
  for (let count = 1; count < 32; count += 1) assert.equal((await previews.start(scope, body([]))).status, 202);
  assert.equal((await previews.start(scope, body([]))).status, 429);
  assert.equal(previews.read(scope, first.id).payload.length, exact.payload.length);
});

test('preview uses DNS GET values for the apex SOA and zone count', async () => {
  const call = transport();
  const zone = { type: 'Microsoft.Network/dnsZones', name: 'example.test', location: 'global', apiVersion: '2018-05-01' };
  await deploy(call, body([zone]));
  const soa = { type: zone.type + '/SOA', name: zone.name + '/@', apiVersion: zone.apiVersion,
    properties: { TTL: 1200 } };
  const existing = await read(call, soa);
  soa.properties.SOARecord = existing.properties.SOARecord;
  const [change] = await applyPreview(call, body([soa]));
  await checkModify(change, call, soa, existing);
  assert.deepEqual(change.delta, [{ path: 'properties.TTL', propertyChangeType: 'Modify', before: 3600, after: 1200 },
    { path: 'location', propertyChangeType: 'Create', after: 'global' },
    { path: 'tags', propertyChangeType: 'Create', after: {} },
  ]);

  const record = { ...soa, type: zone.type + '/A', name: zone.name + '/web',
    properties: { TTL: 1200, ARecords: [{ ipv4Address: '192.0.2.1' }] } };
  const changedZone = (await changesFor(call, body([record]))).find(change => change.resourceId === resourceId(zone));
  assert.equal(changedZone.changeType, 'Modify');
  assert.deepEqual(changedZone.delta, [{ path: 'properties.numberOfRecordSets', propertyChangeType: 'Modify', before: 2, after: 3 }]);
});

test('preview charges each delta before serializing the change', async t => {
  const store = fixture();
  const resource = { id: resourceId(nsg), name: nsg.name, type: nsg.type,
    properties: { ['é'.repeat(1024)]: Object.fromEntries(Array.from({ length: 256 }, (_, i) => [i, 'before'])) } };
  const updated = structuredClone(resource);
  for (const key of Object.keys(updated.properties)) {
    for (const leaf of Object.keys(updated.properties[key])) updated.properties[key][leaf] = 'after';
  }
  const previews = syntheticPreview(store, resource, updated);
  const stringify = JSON.stringify;
  let serializedEntries = 0;
  t.mock.method(JSON, 'stringify', (value, ...args) => {
    serializedEntries += value?.delta?.length ?? 0;
    return stringify(value, ...args);
  });
  assert.equal((await syntheticPoll(previews)).status, 'Failed');
  assert.equal(serializedEntries, 0);
  assert.equal((await syntheticPoll(previews, 'ResourceIdOnly')).status, 'Succeeded');
});

test('preview compares declared locks in a group with only locks', async () => {
  const store = fixture(), call = transport(store);
  const lock = { type: 'Microsoft.Authorization/locks', apiVersion: '2020-05-01',
    name: 'guard', properties: { level: 'CanNotDelete' } };
  const other = { ...lock, name: 'other' };
  await deploy(call, body([other]));
  const id = resourceId(lock);
  const created = { id, name: lock.name, type: lock.type, properties: lock.properties };
  for (const [change, idsChange] of [
    [{ resourceId: id, changeType: 'Create', after: created }, 'Create'],
    [{ resourceId: id, changeType: 'NoChange', before: created, after: created }, 'Deploy'],
    [{ resourceId: id, changeType: 'Modify', before: created,
      after: { ...created, properties: { level: 'ReadOnly' } },
      delta: [{ path: 'properties.level', propertyChangeType: 'Modify', before: 'CanNotDelete', after: 'ReadOnly' }] }, 'Deploy'],
  ]) {
    const input = { ...lock, properties: change.after.properties };
    assert.deepEqual(await changesFor(call, body([input])), [change]);
    assert.deepEqual(await changesFor(call, body([input], 'ResourceIdOnly')), [{ resourceId: id, changeType: idsChange }]);
    assert.deepEqual(store.managementLocks.get(id.toLowerCase())?.properties.level, change.before?.properties.level);
    assert.equal(store.managementLocks.size, change.before ? 2 : 1);
    assert.equal(store.resources.size, 0);
    await deploy(call, body([input]));
    assert.deepEqual(await read(call, lock), change.after);
  }
});

test('preview compares the declared SQL encryption setting', async () => {
  const call = transport();
  const server = { type: 'Microsoft.Sql/servers', name: 'sql1', location: 'westus2', apiVersion: '2023-08-01' };
  const database = { ...server, type: server.type + '/databases', name: 'sql1/orders', dependsOn: [resourceId(server)] };
  const setting = { type: database.type + '/transparentDataEncryption', name: database.name + '/current',
    apiVersion: server.apiVersion, properties: { state: 'Enabled' } };
  await deploy(call, body([server, database]));
  await deploy(call, body([setting]));
  const before = await read(call, setting), id = resourceId(setting);
  setting.properties.state = 'Disabled';
  const after = { ...before, properties: { state: 'Disabled' } };
  const expected = { resourceId: id, changeType: 'Modify', before, after,
    delta: [{ path: 'properties.state', propertyChangeType: 'Modify', before: 'Enabled', after: 'Disabled' }] };
  assert.deepEqual((await changesFor(call, body([setting]))).filter(change => change.changeType !== 'Ignore'), [expected]);
  assert.deepEqual(await changesFor(call, body([setting], 'ResourceIdOnly')),
    [{ resourceId: id, changeType: 'Deploy' }, { resourceId: resourceId(database), changeType: 'Deploy' }]);
  assert.deepEqual(await read(call, setting), before);
  await deploy(call, body([setting]));
  assert.deepEqual(await read(call, setting), after);
});

test('preview refuses group declared roles stored at subscription scope', async () => {
  const call = transport();
  const role = { type: 'Microsoft.Authorization/roleDefinitions', apiVersion: '2022-04-01',
    name: '00000000-0000-0000-0000-000000000123', properties: { roleName: 'Preview reader',
      assignableScopes: [groupId], permissions: [{ actions: ['Microsoft.Resources/subscriptions/resourceGroups/read'] }] } };
  const canonicalId = resourceId(role).replace('/resourceGroups/' + group, '');
  const rolePath = canonicalId + '?api-version=' + role.apiVersion;
  for (const description of ['Initial', 'Updated']) {
    const before = await call('GET', rolePath);
    role.properties.description = description;
    for (const format of ['FullResourcePayloads', 'ResourceIdOnly']) {
      const result = await preview(call, body([role], format));
      assert.deepEqual(result, { status: 'Failed', error: { code: 'GlobalStackWhatIfNotImplemented',
        message: 'Preview a template with readable resources in this group.' } });
      const after = await call('GET', rolePath);
      assert.equal(after.status, before.status);
      assert.deepEqual(after.body, before.body);
    }
    await deploy(call, body([role]));
    const actual = await getResource(call, canonicalId, role.apiVersion);
    assert.equal(actual.id, canonicalId);
    assert.equal(actual.properties.description, description);
  }
});

test('Cosmos throughput preview compares the setting and database GETs', async () => {
  const call = transport();
  const account = { type: 'Microsoft.DocumentDB/databaseAccounts', apiVersion: '2024-08-15',
    name: 'preview-cosmos', location: 'westus2', kind: 'GlobalDocumentDB',
    properties: { databaseAccountOfferType: 'Standard', locations: [{ locationName: 'westus2', failoverPriority: 0 }] } };
  const database = { type: account.type + '/sqlDatabases', apiVersion: account.apiVersion, name: account.name + '/db',
    properties: { resource: { id: 'db' }, options: { throughput: 500 } } };
  await deploy(call, body([account, database]));
  const before = await read(call, database);
  const id = resourceId(database), view = { type: database.type + '/throughputSettings',
    name: database.name + '/default', apiVersion: database.apiVersion, properties: { resource: { throughput: 600 } } };
  const viewId = resourceId(view), viewBefore = await read(call, view);
  const explicit = await changesFor(call, body([view]));
  assert.deepEqual(explicit.filter(change => change.changeType !== 'Ignore').map(change => [change.resourceId, change.changeType]),
    [[viewId, 'Modify'], [id, 'Modify']]);
  const setting = explicit.find(change => change.resourceId === viewId);
  assert.deepEqual(setting.before, viewBefore);
  assert.deepEqual(setting.delta, [{ path: 'properties.resource.throughput', propertyChangeType: 'Modify', before: 500, after: 600 }]);
  assert.deepEqual(explicit.find(change => change.resourceId === id).delta,
    [{ path: 'properties.options.throughput', propertyChangeType: 'Modify', before: 500, after: 600 }]);
  assert.deepEqual(await changesFor(call, body([view], 'ResourceIdOnly')),
    [{ resourceId: viewId, changeType: 'Deploy' }, { resourceId: id, changeType: 'Deploy' }]);
  assert.deepEqual(await read(call, view), viewBefore);
  assert.deepEqual(await read(call, database), before);
  database.properties.options.throughput = 600;
  const input = body([database]), changes = await applyPreview(call, input);
  const [change] = changes;
  assert.deepEqual(changes.map(({ changeType }) => changeType), ['Modify', 'Ignore']);
  assert.equal(change.resourceId, id);
  await checkModify(change, call, database, before);
  assert.equal(change.after.properties.options.throughput, 600);
  const throughput = await getResource(call, id + '/throughputSettings/default', database.apiVersion);
  assert.equal(throughput.properties.resource.throughput, 600);
  assert.deepEqual(setting.after, normalize(throughput));
  assert.equal((await changesFor(call, input))[0].changeType, 'NoChange');
});

test('workflow preview preserves Compose input fields', async () => {
  const call = transport(), inputs = { id: 'document-1', type: 'invoice', etag: 'v1' };
  const workflow = { ...nsg, type: 'Microsoft.Logic/workflows', name: 'invoice', apiVersion: '2019-05-01',
    properties: { definition: { triggers: {}, actions: { Compose: { type: 'Compose', inputs } } } } };
  await deploy(call, body([workflow]));
  const before = await getResource(call, resourceId(workflow), workflow.apiVersion);
  inputs.etag = 'v2';
  const [change] = await applyPreview(call, body([workflow]));
  assert.equal(change.changeType, 'Modify');
  assert.deepEqual(change.before.properties.definition, before.properties.definition);
  assert.deepEqual(change.after.properties.definition, (await getResource(call, resourceId(workflow), workflow.apiVersion)).properties.definition);
  assert.deepEqual(change.delta, [{ path: 'properties.definition.actions.Compose.inputs.etag', propertyChangeType: 'Modify', before: 'v1', after: 'v2' }]);
  assert.equal((await changesFor(call, body([workflow])))[0].changeType, 'NoChange');
});

test('preview returns the safe parameter limit error before polling', async () => {
  const store = fixture(), call = transport(store), input = body([nsg]);
  input.properties.template.parameters = Object.fromEntries(Array.from({ length: 256 }, (_, i) =>
    ['p' + i, { type: 'string', defaultValue: 'fixture' }]));
  assert.equal((await preview(call, input)).status, 'Succeeded');
  input.properties.template.parameters.extra = { type: 'secureString', defaultValue: 'confidential-fixture' };
  const rejected = await call('POST', path + '/whatIf' + query, input);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error.code, 'InvalidTemplate');
  assert.match(rejected.body.error.message, /parameters.*Limit: '256'.*actual: '257'/);
  assert.doesNotMatch(JSON.stringify(rejected.body), /confidential-fixture/);
  assert.equal(rejected.headers.location, undefined);
  assert.equal(store.resources.size + store.deployments.size, 0);
});

test('workspace previews show the linked Monitor scope and keep its existing ID', async () => {
  const call = transport();
  const monitor = { type: 'Microsoft.Insights/privateLinkScopes', apiVersion: '2021-07-01-preview', name: 'monitor',
    location: 'global', properties: { accessModeSettings: { ingestionAccessMode: 'Open', queryAccessMode: 'Open' } } };
  const workspace = { type: 'Microsoft.OperationalInsights/workspaces', apiVersion: '2022-10-01', name: 'logs',
    location: 'westus2', properties: { sku: { name: 'PerGB2018' } } };
  const link = { type: monitor.type + '/scopedResources', apiVersion: monitor.apiVersion, name: monitor.name + '/logs',
    dependsOn: [resourceId(monitor)], properties: { linkedResourceId: resourceId(workspace) } };
  await deploy(call, body([workspace]));
  const changes = await applyPreview(call, body([monitor, link]));
  const projected = changes.find(change => change.resourceId === resourceId(workspace));
  assert.equal(projected.changeType, 'Modify');
  const [entry] = projected.after.properties.privateLinkScopedResources;
  assert.equal(entry.resourceId, resourceId(monitor) + '/scopedResources/logs');
  assert.match(entry.scopeId, /^[a-f0-9-]{36}$/);
  const unchanged = await changesFor(call, body([workspace, monitor, link]));
  assert.deepEqual(unchanged.map(change => change.changeType), ['NoChange', 'NoChange', 'NoChange']);
  assert.deepEqual(unchanged[0].after, await read(call, workspace));
});

test('repeated Web App deployment keeps both outbound addresses', async () => {
  const call = transport();
  const plan = { ...nsg, type: 'Microsoft.Web/serverfarms', name: 'hosting', apiVersion: '2023-12-01',
    kind: 'linux', sku: { name: 'B1' }, properties: { reserved: true } };
  const site = { ...plan, type: 'Microsoft.Web/sites', name: 'preview-web-app', kind: 'app,linux', sku: undefined,
    dependsOn: ["[resourceId('Microsoft.Web/serverfarms', 'hosting')]"],
    properties: { serverFarmId: "[resourceId('Microsoft.Web/serverfarms', 'hosting')]" } };
  const input = body([plan, site]);
  await deploy(call, input);
  const readSite = async () => (await getResource(call, resourceId(site), site.apiVersion)).properties;
  const before = await readSite(), changes = await applyPreview(call, input), after = await readSite();
  assert.deepEqual(changes.map(change => change.changeType), ['NoChange', 'NoChange']);
  for (const key of ['outboundIpAddresses', 'possibleOutboundIpAddresses']) {
    assert.deepEqual([typeof before[key], changes[1].before.properties[key], changes[1].after.properties[key], after[key]],
      ['string', before[key], before[key], before[key]]);
  }
});

const logPlan = { type: 'Microsoft.Web/serverfarms', name: 'log-hosting', apiVersion: '2024-04-01',
  location: 'westus2', kind: 'linux', sku: { name: 'S1' }, properties: { reserved: true } };
const logSite = { type: 'Microsoft.Web/sites', name: 'preview-logs', apiVersion: logPlan.apiVersion,
  location: logPlan.location, dependsOn: [resourceId(logPlan)], properties: { serverFarmId: resourceId(logPlan) } };
const logConfig = parent => ({ type: parent.type + '/config', name: parent.name + '/LoGs', apiVersion: parent.apiVersion });

test('App Service log previews refuse credential bearing configuration', async () => {
  const store = fixture();
  const { call, other } = await callerTransport(store);
  const slot = { ...logSite, type: logSite.type + '/slots', name: logSite.name + '/staging' };
  await deploy(call, body([logPlan, logSite]));
  assert.equal((await call('PUT', resourceId(slot) + '?api-version=' + slot.apiVersion, slot)).status, 200);
  const sentinel = 'synthetic-log-credential';
  const httpLogs = { azureBlobStorage: { enabled: true, sasUrl: 'https://storage.example.test/logs?sig=' + sentinel } };
  const clean = value => assert.ok(!JSON.stringify(value).includes(sentinel), 'Log credential was returned or recorded');
  const calls = store.calls.length;
  const siteWithLogs = { ...logSite, dependsOn: [], properties: { ...logSite.properties, httpLogs } };
  await deploy(call, body([siteWithLogs]));
  const refused = { status: 'Failed', error: { code: 'GlobalStackWhatIfNotImplemented',
    message: 'App Service configuration that can hold credentials cannot be shown. Deploy to a separate local instance.' } };
  const check = async input => {
    const accepted = await call('POST', path + '/whatIf' + query, input);
    const first = await pollPreview(call, accepted), second = await pollPreview(call, accepted);
    const denied = await call('GET', operationPath(accepted.headers.location), null, other);
    clean([accepted, first, second, denied]);
    assert.deepEqual([denied.status, denied.body.error?.message], [403, 'Local preview requires owner access.']);
    assert.deepEqual([first, second], [refused, refused]);
  };
  for (const parent of [logSite, slot]) {
    const logs = logConfig(parent), id = resourceId(logs).toLowerCase();
    await deploy(call, body([{ ...logs, properties: { httpLogs } }]));
    const stored = structuredClone(store.resources.get(id));
    assert.ok(JSON.stringify(stored).includes(sentinel));
    const reference = "[reference('" + resourceId(logs) + "').httpLogs.azureBlobStorage.sasUrl]";
    for (const format of ['FullResourcePayloads', 'ResourceIdOnly']) {
      await check(body([{ ...logs, properties: { httpLogs } }], format));
      await check(body([{ ...nsg, tags: { value: reference } }], format));
    }
    assert.deepEqual(store.resources.get(id), stored);
  }
  clean(store.calls.slice(calls));
  assert.ok(store.calls.slice(calls).some(entry => entry.method === 'POST' && entry.path.endsWith('/whatIf')));
});

test('App Service log references only return readable values in previews', async () => {
  const store = fixture(), call = transport(store), actual = transport();
  const credential = 'synthetic-reference-credential';
  const site = { ...logSite, properties: { ...logSite.properties, httpLogs: {
    azureBlobStorage: { enabled: true, sasUrl: credential },
  } } };
  const initial = body([logPlan, site]);
  await deploy(call, initial);
  await deploy(actual, initial);
  const stored = structuredClone([...store.resources]);
  const deployments = structuredClone([...store.deployments]);
  const calls = store.calls.length;
  const refused = { status: 'Failed', error: { code: 'GlobalStackWhatIfNotImplemented',
    message: 'Use only readable configuration fields in resource references for what-if.' } };
  for (const full of [false, true]) {
    const logs = full ? `reference('${resourceId(site)}', '${site.apiVersion}', 'Full').properties.httpLogs`
      : `reference('${resourceId(site)}').httpLogs`;
    const tagged = value => ({ ...nsg, tags: { value } });
    const enabled = tagged(`[string(${logs}.azureBlobStorage.enabled)]`);
    const conditional = tagged(`[if(contains(${logs}.azureBlobStorage, 'sasUrl'), 'configured', 'unconfigured')]`);
    await deploy(actual, body([conditional]));
    assert.equal((await read(actual, nsg)).tags.value, 'configured');
    await deploy(actual, body([enabled]));
    assert.equal((await read(actual, nsg)).tags.value, 'true');
    for (const format of ['FullResourcePayloads', 'ResourceIdOnly']) {
      const accepted = await call('POST', path + '/whatIf' + query, body([enabled], format));
      const allowed = await pollPreview(call, accepted);
      assert.deepEqual(await pollPreview(call, accepted), allowed);
      assert.equal(allowed.status, 'Succeeded');
      assert.deepEqual(allowed.properties.changes[0], { resourceId: resourceId(nsg), changeType: 'Create',
        ...(format === 'FullResourcePayloads' && { after: await read(actual, nsg) }) });
      for (const resource of [conditional, tagged(`[string(${logs})]`), tagged(`[${logs}.azureBlobStorage.sasUrl]`)]) {
        const start = await call('POST', path + '/whatIf' + query, body([resource], format));
        const first = await pollPreview(call, start), second = await pollPreview(call, start);
        assert.ok(!JSON.stringify([start, first, second]).includes(credential));
        assert.deepEqual([first.status, second.status], ['Failed', 'Failed']);
        assert.deepEqual([first, second], [refused, refused]);
      }
    }
  }
  assert.deepEqual([...store.resources], stored);
  assert.deepEqual([...store.deployments], deployments);
  assert.ok(!JSON.stringify(store.calls.slice(calls)).includes(credential));
});

for (const slot of [false, true]) {
  test(`App Service ${slot ? 'slot' : 'site'} previews refuse changes to hidden log credentials`, async () => {
    const store = fixture(), call = transport(store), actual = transport();
    const resource = slot ? { ...logSite, type: logSite.type + '/slots', name: logSite.name + '/staging',
      dependsOn: [resourceId(logSite)] } : logSite;
    const id = resourceId(resource);
    const credential = 'synthetic-preview-credential', replacement = credential + '-new';
    const logPath = slot ? ['sItEcOnFiG', 'aPpLiCaTiOnLoGs', 'aZuReTaBlEsToRaGe'] : ['hTtPlOgS', 'aZuReBlObStOrAgE'];
    const logged = (url, enabled = true, key = 'sAsUrL') => ({ ...resource, dependsOn: [], properties: {
      ...resource.properties,
      ...logPath.reduceRight((value, segment) => ({ [segment]: value }), { enabled, ...(url === undefined ? {} : { [key]: url }) }),
    } });
    const parents = slot ? [logPlan, logSite] : [logPlan];
    const initial = body([...parents, { ...logged(credential), dependsOn: resource.dependsOn }]);
    const created = await changesFor(call, initial);
    assert.equal(created.find(change => change.resourceId === id).changeType, 'Create');
    const clean = value => assert.ok(!JSON.stringify(value).includes(credential), 'Log credential was returned or recorded');
    clean(created);
    await deploy(call, initial);
    await deploy(actual, initial);
    await deploy(actual, body([logged(replacement)]));
    assert.ok(logPath.reduce((value, key) => value[key], (await read(actual, resource)).properties).sAsUrL === replacement,
      'Deployment did not store the replacement credential');
    const calls = store.calls.length;
    const stored = structuredClone([...store.resources]);
    const unchanged = (await changesFor(call, body([logged(credential)])))[0];
    assert.equal(unchanged.changeType, 'NoChange');
    const visible = (await changesFor(call, body([logged(credential, false, 'sasUrl')])))[0];
    assert.equal(visible.changeType, 'Modify');
    assert.deepEqual(visible.delta,
      [{ path: ['properties', ...logPath, 'enabled'].join('.'), propertyChangeType: 'Modify', before: true, after: false }]);
    clean([unchanged, visible]);
    const refused = { status: 'Failed', error: { code: 'GlobalStackWhatIfNotImplemented',
      message: 'App Service configuration that can hold credentials cannot be shown. Deploy to a separate local instance.' } };
    const check = async updated => {
      const start = await call('POST', path + '/whatIf' + query, body([updated]));
      const first = await pollPreview(call, start), second = await pollPreview(call, start);
      clean([start, first, second]);
      assert.deepEqual([first.status, second.status], ['Failed', 'Failed']);
      assert.deepEqual([first, second], [refused, refused]);
    };
    assert.deepEqual((await changesFor(call, body([logged(replacement)], 'ResourceIdOnly')))[0],
      { resourceId: id, changeType: 'Deploy' });
    await check(logged(replacement));
    await check(logged(replacement, false));
    await check(logged(undefined));
    clean(store.calls.slice(calls));
    assert.deepEqual([...store.resources], stored);
    await deploy(call, body([logged(undefined)]));
    const withoutCredential = structuredClone([...store.resources]);
    const additionCalls = store.calls.length;
    await check(logged(credential));
    clean(store.calls.slice(additionCalls));
    assert.deepEqual([...store.resources], withoutCredential);
  });
}

test('an App Service log deployment can reference its settings', async () => {
  const call = transport();
  const logs = { ...logConfig(logSite), dependsOn: [resourceId(logSite)],
    properties: { httpLogs: { fileSystem: { enabled: true } } } };
  const input = body([logPlan, logSite, logs]);
  input.properties.template.outputs = {
    enabled: { type: 'bool', value: "[reference('" + resourceId(logs) + "').httpLogs.fileSystem.enabled]" },
  };
  await deploy(call, input);
  const result = await getResource(call, path, '2022-09-01');
  assert.equal(result.properties.outputs.enabled.value, true);
});

test('reading versioned NSGs has linear visits and bounded payloads', async t => {
  const store = fixture(), call = transport(store);
  const prototype = Object.getPrototypeOf(store.resources);
  const values = prototype.values;
  let visited = 0;
  t.mock.method(prototype, 'values', function* () {
    for (const item of values.call(this)) {
      visited++;
      yield item;
    }
  });
  let deployed = 0;
  for (const size of [225, 450, 900]) {
    await deploy(call, body(Array.from({ length: size - deployed }, (_, index) => ({ ...nsg, name: 'nsg' + (deployed + index) }))));
    deployed = size;
    visited = 0;
    const changes = await changesFor(call, body([]));
    assert.equal(changes.length, size);
    assert.ok(changes.every(change => change.changeType === 'Ignore'));
    assert.ok(visited <= 8 * size, `${visited} visits for ${size} records`);
  }
  const record = store.resources.get(resourceId({ ...nsg, name: 'nsg0' }).toLowerCase());
  for (const [count, prefix, resources, expected] of [
    [1500, 'x', [], []],
    [2400, 'unrelated-', [storage], [{ resourceId: resourceId(storage), changeType: 'Create' }]],
  ]) {
    store.resources.clear();
    for (let index = 0; index < count; index++) {
      const resource = { ...nsg, name: prefix + index };
      const id = resourceId(resource);
      store.resources.set(id.toLowerCase(), { ...record, name: resource.name, id, apiVersion: nsg.apiVersion });
    }
    await getResource(call, resourceId({ ...nsg, name: prefix + '0' }), nsg.apiVersion);
    const full = await preview(call, body(resources));
    assert.equal(full.status, 'Failed');
    assert.match(full.error.message, /256 KiB.*ResourceIdOnly/);
    const ids = await preview(call, body(resources, 'ResourceIdOnly'));
    assert.equal(ids.status, 'Succeeded');
    assert.deepEqual(ids.properties.changes, expected);
  }
});

test('preview preserves GET IDs when an NSG name changes case', async () => {
  const call = transport(), original = { ...nsg, name: 'myNsg' }, renamed = { ...nsg, name: 'MYNSG' };
  await deploy(call, body([original]));
  const before = await getResource(call, resourceId(original), nsg.apiVersion);
  const [change] = await applyPreview(call, body([renamed]));
  const after = await getResource(call, resourceId(renamed), nsg.apiVersion);
  assert.equal(change.changeType, 'Modify');
  assert.deepEqual([change.resourceId, change.before.id, change.after.id], [after.id, before.id, after.id]);
  assert.deepEqual(change.delta.find(entry => entry.path === 'id'), {
    path: 'id', propertyChangeType: 'Modify', before: resourceId(original), after: resourceId(renamed),
  });
  assert.equal((await changesFor(call, body([renamed])))[0].changeType, 'NoChange');
});

test('waiting previews respect capacity and group lifetime and recover after failure', async () => {
  const store = fixture(), owner = { principal: 'owner' };
  const previews = deploymentPreviews(store, request => {
    if (request.deploymentName === scope.deploymentName) throw new Error('Synthetic failure.');
    return { fork: store, answer: { body: { properties: { provisioningState: 'Succeeded' } } } };
  });
  const start = (request = scope) => previews.start(request, body([]), owner);
  const running = start(), waiting = [start(), start()], overflow = start();
  store.deleteResourceGroup(subscriptionId, group);
  store.putResourceGroup(subscriptionId, group, { location: 'westus2' });
  assert.equal((await overflow).status, 429);
  assert.deepEqual((await Promise.all(waiting)).map(result => result.status), [404, 404]);
  assert.equal(previews.read(scope, (await running).id, owner), null);
  const failed = await start();
  assert.equal(previews.read(scope, failed.id, owner).status, 'Failed');
  assert.equal(previews.read(scope, failed.id, { principal: 'other' }), null);
  const next = { ...scope, deploymentName: 'recovered' };
  const recovered = await start(next);
  assert.equal(previews.read(next, recovered.id, owner).status, 'Succeeded');
});
