import assert from 'node:assert/strict';
import { test } from 'node:test';
import { watchStore } from '../../../apps/emulator/write-evidence.mjs';
import { createPolicyEngine, policyResourceMaps } from '../../azure-control-plane/src/azure-policy.mjs';
import { handleScopeTags } from '../../azure-control-plane/src/resource-tags.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { StoreRefusal, checkTags, recordBytes, storedRecordBytes } from '../../core/src/stored-records.mjs';
import { emulator, group, provider, subscriptionId } from './support/limited-emulator.mjs';

const kib = 1024;
const random = seed => () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
/** What a store holds, counted by loading a copy of it into an empty one. */
const walked = store => { const copy = new ResourceStore({ maxRecordBytes: Infinity }); restoreState(copy, serializeState(store)); return copy.records.used; };
const contents = store => JSON.stringify([store.resourceGroups, store.resources, store.deployments, store.deploymentOperations, store.managementLocks, ...policyResourceMaps(store),
  store.resourceTimes, store.heldProvisioning, store.storageDeletions, store.searchKeys].map(map => [...map].sort(([a], [b]) => (a < b ? -1 : 1))));

/** Random writes and removals over few names, so that they often meet the same record. `inside` leaves out what `atomic` does not take back: reads that end provisioning, and restores. */
function operations(store, next, inside = false) {
  const pick = list => list[Math.floor(next() * list.length)], name = prefix => prefix + Math.floor(next() * 4);
  const text = () => pick(['x', 'é', '中', '\u0001', '"']).repeat(Math.floor(next() * 3000));
  const resourceGroupName = name('g'), deploymentName = name('d');
  const put = (providerNamespace, typePath, properties, more = {}) => () => store.putResource({ subscriptionId, resourceGroupName, providerNamespace, typePath, apiVersion: '2023-01-01',
    capability: capabilityForResourceType(`${providerNamespace}/${typePath.split('/').filter((_, index) => index % 2 === 0).join('/')}`), body: { location: 'eastus', properties, ...more } });
  const scope = `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroupName}`, target = pick([scope, `${scope}/providers/Microsoft.Storage/storageAccounts/${name('acct')}`]);
  const [, , assignments] = policyResourceMaps(store), assigned = `${target}/providers/Microsoft.Authorization/policyAssignments/a`, lock = `${target}/providers/Microsoft.Authorization/locks/l`;
  const account = { subscriptionId, resourceGroupName, providerNamespace: 'Microsoft.Storage', typePath: `storageAccounts/${name('acct')}` };
  const steps = [
    () => store.managementLocks.set(lock.toLowerCase(), { id: lock, name: 'l', properties: { level: 'ReadOnly' } }),
    () => store.managementLocks.delete(lock.toLowerCase()),
    () => (store.resources.has(target.toLowerCase()) || store.resourceGroups.has(target.toLowerCase())) && assignments.set(assigned.toLowerCase(), { scope: target, body: { id: assigned } }),
    // A record is replaced through a delete, as the settings of a static site are.
    () => store.atomic(() => { store.deleteResource(account); put('Microsoft.Storage', account.typePath, { note: text().repeat(4) })(); }),
    () => { const [record] = store.resources.values(); if (record) store.change(record, { etag: pick([undefined, text()]), tags: { note: 'n'.repeat(next() * 256) } }); },
    () => store.putResourceGroup(subscriptionId, resourceGroupName, { location: 'eastus', tags: { note: 'n'.repeat(next() * 256) } }),
    put('Microsoft.Storage', `storageAccounts/${name('acct')}`, { [name('p')]: text(), list: Array.from({ length: next() * 40 }, () => ({})) }),
    put('Microsoft.Network', `virtualNetworks/${name('net')}`, { addressSpace: { addressPrefixes: ['10.0.0.0/16'] },
      subnets: Array.from({ length: next() * 5 }, (_, index) => ({ name: `s${index}`, properties: { addressPrefix: `10.0.${index}.0/24`, note: text() } })) }),
    put('Microsoft.ServiceBus', `namespaces/${name('bus')}`, { note: text() }, { sku: { name: 'Standard' } }),
    put('Microsoft.ContainerService', `managedClusters/${name('aks')}`, { agentPoolProfiles: [{ name: name('pool'), count: 1 }, { name: 'pool9', count: 1 }] }, { tags: { note: 'n'.repeat(next() * 256) } }),
    put('Microsoft.ContainerService', `managedClusters/aks1/agentPools/${name('pool')}`, { count: 2 }),
    // As handlers save: a record is stored, and then changed or refused with others.
    () => store.atomic(() => {
      const { resource } = put('Microsoft.Storage', `storageAccounts/${name('acct')}`, {})();
      store.deleteDeployment({ subscriptionId, resourceGroupName, deploymentName });
      store.change(store.resources.get(resource.id.toLowerCase()), { properties: { note: text().repeat(4) } });
    }),
    () => store.putDeployment({ subscriptionId, resourceGroupName, deploymentName, body: { properties: { provisioningState: 'Succeeded', outputs: text() } } }),
    () => store.putDeploymentOperations({ subscriptionId, resourceGroupName, deploymentName, operations: [{ operationId: 'a', note: text() }] }),
    () => handleScopeTags({ store, method: pick(['PUT', 'PATCH']), pathname: `${target}/providers/Microsoft.Resources/tags/default`, body: { operation: pick(['Merge', 'Replace', 'Delete']), properties: { tags: { [name('t')]: 'v'.repeat(next() * 256) } } } }),
    () => store.holdProvisioning({ subscriptionId, resourceGroupName, providerNamespace: 'Microsoft.Storage', typePath: `storageAccounts/${name('acct')}` }, { state: 'Updating', until: 0, terminalStatus: 'Failed', error: { code: 'Held', message: 'm'.repeat(100) } }),
    () => store.deleteResource({ subscriptionId, resourceGroupName, providerNamespace: 'Microsoft.Network', typePath: `virtualNetworks/${name('net')}` }),
    () => store.deleteResource({ subscriptionId, resourceGroupName, providerNamespace: 'Microsoft.Storage', typePath: `storageAccounts/${name('acct')}` }),
    () => store.deleteResource({ subscriptionId, resourceGroupName, providerNamespace: 'Microsoft.ContainerService', typePath: `managedClusters/aks1/agentPools/${name('pool')}` }),
    () => store.deleteDeployment({ subscriptionId, resourceGroupName, deploymentName }),
    () => next() < 0.3 && store.deleteResourceGroup(subscriptionId, resourceGroupName),
  ];
  if (!inside) {
    steps.push(
      () => store.getResource({ subscriptionId, resourceGroupName, providerNamespace: 'Microsoft.ServiceBus', typePath: `namespaces/${name('bus')}` }),
      () => store.settleHeldProvisioning(),
      () => store.completeAsyncProvisioning(),
      () => next() < 0.1 && restoreState(store, serializeState(store)),
      () => next() < 0.05 && restoreState(store, serializeState(new ResourceStore())),
    );
  }
  const several = () => { for (let count = 1 + next() * 3; count > 0; count -= 1) operations(store, next, true)(); };
  // A refusal inside is caught, and the work around it goes on or is refused itself.
  steps.push(...Array(4).fill(() => store.atomic(() => {
    several();
    const before = contents(store), used = store.records.used;
    try { store.atomic(several); } catch (error) {
      assert.ok(error instanceof StoreRefusal, error.stack);
      assert.ok(contents(store) === before && store.records.used === used, 'an inner refusal left something');
    }
    several();
  })));
  return pick(steps);
}

for (const indexGroups of [false, true]) {
  test(`the count of a random run is what a walk finds, and a refused write changes nothing (${indexGroups ? 'indexed' : 'plain'} store)`, () => {
    const next = random(7), store = new ResourceStore({ indexGroups, maxRecordBytes: 60 * kib });
    createPolicyEngine({ store, deploy() {} });
    // Provisioning moves on without a write.
    const provisioning = new Set(['provisioningState', 'lifecycleState', 'status', 'error']);
    // What the grader is told, applied to a model of the store.
    const told = [], model = new Map(), texts = () => new Map([store.resourceGroups, store.resources, store.deployments, store.managementLocks, ...policyResourceMaps(store)].flatMap(map => [...map].map(([key, record]) => [key, JSON.stringify(record, (name, value) => (provisioning.has(name) ? undefined : value))])));
    watchStore(store, (list, id) => told.push([list, id.toLowerCase()]));
    let refused = 0;
    for (let step = 0; step < 4000; step += 1) {
      const work = operations(store, next), before = contents(store), used = store.records.used, stored = texts();
      told.length = 0;
      try { work(); } catch (error) {
        assert.ok(error instanceof StoreRefusal && error.status === 413, error.stack);
        const after = contents(store), at = [...before].findIndex((character, index) => character !== after[index]);
        assert.equal(after.slice(at - 80, at + 80), before.slice(at - 80, at + 80), `step ${step}: ${work}`);
        assert.ok(after === before);
        assert.equal(store.records.used, used);
        assert.deepEqual(told, [], `step ${step}: ${work}`);
        refused += 1;
      }
      assert.equal(store.records.used, walked(store), `step ${step}: ${work}`);
      for (const kept of [store.resourceTimes, store.searchKeys, store.heldProvisioning]) assert.ok([...kept.keys()].every(key => store.resources.has(key)), `step ${step}: ${work}`);
      for (const [list, id] of told) if (list === 'written') model.set(id, true); else model.delete(id);
      const now = texts();
      assert.deepEqual([...model.keys()].sort(), [...now.keys()].sort(), `step ${step}: ${work}`);
      for (const [key, record] of now) assert.ok(stored.get(key) === record || told.some(([list, id]) => list === 'written' && id === key), `step ${step}: ${key} ${work}`);
    }
    assert.ok(refused > 100, `${refused} refusals`);
    for (const { id } of [...store.resourceGroups.values()]) store.deleteResourceGroup(subscriptionId, id.split('/').at(-1));
    for (const { id } of [...store.resources.values(), ...store.deployments.values()]) store.deleteResourceGroup(subscriptionId, id.split('/')[4]);
    store.deploymentOperations.clear();
    assert.equal(store.records.used, 0);
  });
}

test('a record counts for at least its text in an answer', () => {
  const nested = depth => { let value = {}; for (let level = 0; level < depth; level += 1) value = level % 2 ? [value] : { a: value }; return value; };
  for (const value of ['"\u0001\ud800é中😀'.repeat(50), Array(500).fill(nested(100)), Array(500).fill([[]]), Array(500).fill(-1.7976931348623157e308), Object.fromEntries(Array.from({ length: 500 }, (_, index) => [`"${index}`, null]))]) {
    assert.ok(recordBytes({ value }) >= Buffer.byteLength(JSON.stringify({ value: [{ value }] }, null, 2)) - 100);
  }
  // Names that are large integers make V8 set aside room for all smaller ones when it copies the object.
  assert.ok(recordBytes({ 1020: 0 }) > 12_000);
});

test('a refused write leaves the group index in use, and finished operations are not kept without end', () => {
  const store = new ResourceStore({ indexGroups: true, maxRecordBytes: 60 * kib }), prefix = `/subscriptions/${subscriptionId}/resourcegroups/g/providers/`;
  const route = { subscriptionId, resourceGroupName: 'g', providerNamespace: 'Microsoft.Network', typePath: 'virtualNetworks/net' };
  const network = count => store.putResource({ ...route, apiVersion: '2023-09-01', capability: capabilityForResourceType('Microsoft.Network/virtualNetworks'),
    body: { location: 'eastus', properties: { subnets: Array.from({ length: count }, (_, index) => ({ name: `s${index}`, properties: { addressPrefix: '10.0.0.0/24' } })) } } });
  store.putResourceGroup(subscriptionId, 'g', { location: 'eastus' });
  network(1);
  assert.throws(() => network(500), StoreRefusal);
  assert.equal(store.resources.groupKeys(prefix)?.length, 2);
  const held = { ...route, typePath: 'virtualNetworks/held' };
  store.putResource({ ...held, apiVersion: '2023-09-01', capability: capabilityForResourceType('Microsoft.Network/virtualNetworks'), body: { location: 'eastus', properties: {} } });
  store.holdProvisioning(held, { state: 'Updating', until: Infinity, terminalStatus: 'Succeeded' });
  store.registerAsyncOperation('failed', { providerRoute: route, result: { deferredProvisioningError: { code: 'Refused', message: 'm' } } });
  store.registerAsyncOperation('running', { providerRoute: held });
  store.asyncOperations[Symbol.iterator] = () => assert.fail('Eviction scanned the operation registry');
  for (let index = 0; index < 1100; index += 1) store.registerAsyncOperation(`o${index}`, { providerRoute: route });
  assert.equal(store.asyncOperations.size, 1001);
  assert.deepEqual(['o1099', 'failed', 'running'].map(id => store.asyncOperationStatus(id)?.status), ['Succeeded', 'Failed', 'InProgress']);

  // Meeting one that runs again and again does not make room for more, and many that ran at once make room when they end.
  const more = (count, providerRoute) => { for (let index = 0; index < count; index += 1) store.registerAsyncOperation(`m${added += 1}`, { providerRoute }); };
  let added = 0;
  more(20_000, route);
  assert.equal(store.asyncOperations.size, 1001);
  more(3000, held);
  assert.ok(store.asyncOperations.size > 3000);
  store.holdProvisioning(held, { state: 'Updating', until: 0, terminalStatus: 'Succeeded' });
  more(3000, route);
  assert.equal(store.asyncOperations.size, 1001);
  store.holdProvisioning(held, { state: 'Updating', until: Infinity, terminalStatus: 'Succeeded' });

  // The bound of failed operations holds for running ones too, and still holds after the state is replaced.
  const fail = (id, providerRoute) => store.registerAsyncOperation(id, { providerRoute, result: { deferredProvisioningError: { code: 'Refused', message: 'm' } } });
  for (let index = 0; index < 10_100; index += 1) fail(`f${index}`, held);
  assert.equal(store.asyncOperations.size, 11_000);
  assert.deepEqual(['failed', 'f99', 'f100'].map(id => store.asyncOperationStatus(id)?.status), [undefined, undefined, 'InProgress']);
  const { order } = store.operationQueues.Failed;
  restoreState(store, serializeState(store));
  assert.notEqual(store.operationQueues.Failed.order, order, 'an old iterator keeps the IDs of before in memory');
  for (let index = 0; index < 1100; index += 1) store.registerAsyncOperation(`r${index}`, { providerRoute: route });
  assert.deepEqual([store.asyncOperations.size, store.asyncOperationStatus('r99'), store.asyncOperationStatus('r100').status], [1000, null, 'Succeeded']);
});

test('the setting is a positive whole number', () => {
  assert.equal(storedRecordBytes({}), 32 * kib * kib);
  assert.equal(storedRecordBytes({ GLOBALSTACK_STORED_RECORD_BYTES: '4096' }), 4096);
  for (const value of ['0', '-1', '1.5', 'much', '']) assert.throws(() => storedRecordBytes({ GLOBALSTACK_STORED_RECORD_BYTES: value }), /positive whole number of bytes/);
});

const storage = '2023-01-01', groups = '2022-09-01', account = name => provider(`Microsoft.Storage/storageAccounts/${name}`);
const accountBody = (size, tags) => ({ location: 'eastus', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', ...(tags ? { tags } : {}), properties: { note: 'x'.repeat(size) } });
const deploymentPath = name => provider(`Microsoft.Resources/deployments/${name}`);
const deployment = (...resources) => ({ properties: { mode: 'Incremental', template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources } } });
const accountResource = (name, size, tags) => ({ type: 'Microsoft.Storage/storageAccounts', apiVersion: storage, name, ...accountBody(size, tags) });

test('a full emulator refuses growth, says why in the log, and can be emptied', async t => {
  const { arm, ok, grader } = await emulator(t, { GLOBALSTACK_STORED_RECORD_BYTES: String(64 * kib) });
  await ok('PUT', account('large'), storage, accountBody(50 * kib));
  const before = (await grader('/resources')).text;
  const refused = await arm('PUT', account('second'), storage, accountBody(20 * kib));
  assert.equal(refused.status, 413);
  assert.equal(refused.json.error.code, 'GlobalStackStorageLimitExceeded');
  assert.equal((await arm('PUT', account('large'), storage, accountBody(70 * kib))).status, 413);
  // A virtual network is stored with its subnets, or not at all.
  const network = { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: Array.from({ length: 12 }, (_, index) => ({ name: `s${index}`, properties: { addressPrefix: `10.0.${index}.0/24` } })) } };
  assert.equal((await arm('PUT', provider('Microsoft.Network/virtualNetworks/net'), '2023-09-01', network)).status, 413);
  assert.equal((await grader('/resources')).text, before);
  const completions = (await grader('/activity')).json.entries.filter(entry => entry.status === 413);
  assert.deepEqual(completions.map(entry => entry.limit), ['storedRecords', 'storedRecords', 'storedRecords']);

  await ok('PUT', account('large'), storage, accountBody(49 * kib));
  await ok('DELETE', account('large'), storage);
  await ok('PUT', account('second'), storage, accountBody(20 * kib));
  await ok('DELETE', group, groups);
  await ok('PUT', group, groups, { location: 'eastus' });
  await ok('PUT', account('large'), storage, accountBody(50 * kib));
});

test('the log names nothing for a write that was taken back, and what the steps before it stored', async t => {
  const container = size => ({ location: 'eastus', properties: { osType: 'Linux', containers: [{ name: 'c', properties: { image: 'nginx', command: ['y'.repeat(size)], resources: { requests: { cpu: 1, memoryInGB: 1 } } } }] } });
  const path = provider('Microsoft.ContainerInstance/containerGroups/cg'), version = '2023-05-01';
  const { arm, ok, grader } = await emulator(t, { GLOBALSTACK_STORED_RECORD_BYTES: String(64 * kib) });
  const last = async () => { const entry = (await grader('/activity')).json.entries.filter(item => item.phase === 'completion').at(-1); return [entry.status, entry.written ?? [], entry.removed ?? []]; };
  await ok('PUT', account('large'), storage, accountBody(44 * kib));
  // The group is stored, and does not fit once its state is added.
  assert.equal((await arm('PUT', path, version, container(4000))).status, 413);
  assert.deepEqual(await last(), [413, [], []]);
  await ok('PUT', path, version, container(10));
  assert.deepEqual(await last(), [201, [path], []]);
  assert.equal((await arm('PUT', path, version, container(4000))).status, 413);
  assert.deepEqual(await last(), [413, [], []]);
  await ok('DELETE', path, version);
  await ok('DELETE', account('large'), storage);
  assert.equal((await arm('PUT', deploymentPath('partly'), groups, deployment(accountResource('fits', 1), accountResource('large', 70 * kib)))).status, 413);
  const [status, written, removed] = await last();
  assert.deepEqual([status, [...written].sort(), removed], [413, [deploymentPath('partly'), account('fits')].sort(), []]);
});

test('a deployment whose template does not fit keeps its output and operations', async t => {
  const { arm, ok } = await emulator(t, { GLOBALSTACK_STORED_RECORD_BYTES: String(64 * kib) });
  const id = deploymentPath('large');
  const body = deployment({ type: 'Microsoft.Network/networkSecurityGroups', apiVersion: '2023-09-01', name: 'nsg', location: 'eastus', properties: {} });
  const value = 'x'.repeat(30_000);
  body.properties.template.outputs = { note: { type: 'string', value } };
  const result = await arm('PUT', id, groups, body);
  assert.equal(result.status, 201);
  assert.equal(result.json.properties.provisioningState, 'Succeeded');
  assert.equal((await ok('GET', id, groups)).json.properties.outputs.note.value, value);
  assert.deepEqual((await ok('GET', id + '/operations', groups)).json.value.map(op => op.properties.provisioningState), ['Succeeded', 'Succeeded']);
  assert.equal((await arm('POST', id + '/exportTemplate', groups)).status, 404);
});

test('the template of a replacement fits once the old operations are gone', async t => {
  const { ok } = await emulator(t, { GLOBALSTACK_STORED_RECORD_BYTES: '75000' });
  const id = deploymentPath('again');
  const group = name => ({ type: 'Microsoft.Network/networkSecurityGroups', apiVersion: '2023-09-01', name, location: 'eastus', properties: {} });
  await ok('PUT', id, groups, deployment(group('a'), group('b'), group('c')));
  const template = { resources: [], metadata: { description: 'x'.repeat(22_000) } };
  await ok('PUT', id, groups, { properties: { template } });
  assert.deepEqual((await ok('POST', id + '/exportTemplate', groups)).json, { template });
});

test('a deployment that does not fit fails at its step and leaves a record', async t => {
  const { arm, ok, grader } = await emulator(t, { GLOBALSTACK_STORED_RECORD_BYTES: String(64 * kib) });
  const failed = await arm('PUT', deploymentPath('large'), groups, deployment(accountResource('fits', kib), accountResource('large', 70 * kib)));
  assert.equal(failed.status, 413);
  assert.equal(failed.json.error.code, 'GlobalStackStorageLimitExceeded');
  await ok('GET', account('fits'), storage);
  assert.equal((await arm('GET', account('large'), storage)).status, 404);
  const record = (await ok('GET', deploymentPath('large'), groups)).json;
  assert.equal(record.properties.provisioningState, 'Failed');
  assert.deepEqual((await ok('GET', `${deploymentPath('large')}/operations`, groups)).json.value.map(({ properties }) => properties.provisioningState), ['Succeeded', 'Failed']);
  assert.equal((await arm('POST', deploymentPath('large') + '/exportTemplate', groups)).status, 404);
  assert.equal((await grader('/activity')).json.entries.find(entry => entry.status === 413).limit, 'storedRecords');

  // The steps fit, and the record with its outputs does not.
  const long = deployment(accountResource('other', 20 * kib));
  long.properties.template.outputs = { note: { type: 'string', value: 'y'.repeat(40 * kib) } };
  assert.equal((await arm('PUT', deploymentPath('outputs'), groups, long)).status, 413);
  const short = (await ok('GET', deploymentPath('outputs'), groups)).json;
  assert.deepEqual([short.properties.provisioningState, short.properties.error.code], ['Failed', 'GlobalStackStorageLimitExceeded']);
  await ok('GET', account('other'), storage);

  // Without room for a record nothing starts.
  for (let index = 0; (await arm('PUT', account(`filler${index}`), storage, accountBody(3 * kib))).status < 300; index += 1) assert.ok(index < 20);
  assert.equal((await arm('PUT', deploymentPath('late'), groups, deployment(accountResource('late', 1)))).status, 413);
  assert.equal((await arm('GET', account('late'), storage)).status, 404);
});

test('an honest template of 800 resources fits, and without the grader nothing is limited', async t => {
  const rules = Array.from({ length: 12 }, (_, index) => ({ name: `r${index}`, properties: { protocol: 'Tcp', sourcePortRange: '*', destinationPortRange: String(1000 + index),
    sourceAddressPrefix: '*', destinationAddressPrefix: '*', access: 'Allow', priority: 100 + index, direction: 'Inbound', description: 'rule '.repeat(6) } }));
  const resources = Array.from({ length: 800 }, (_, index) => ({ type: 'Microsoft.Network/networkSecurityGroups', apiVersion: '2023-09-01', name: `nsg${index}`, location: 'eastus',
    tags: { env: 'prod', note: 'y'.repeat(200) }, properties: { securityRules: rules } }));
  const limited = await emulator(t);
  for (const attempt of [201, 200]) {
    const made = await limited.arm('PUT', deploymentPath('honest'), groups, deployment(...resources));
    assert.deepEqual([made.status, made.json.properties?.provisioningState], [attempt, 'Succeeded'], made.text.slice(0, 500));
  }
  assert.equal((await limited.ok('GET', `${group}/resources`, groups)).json.value.length, 800);
  const open = await emulator(t, { GLOBALSTACK_GRADER_PORT: 'off', GLOBALSTACK_STORED_RECORD_BYTES: '1024' });
  await open.ok('PUT', account('large'), storage, accountBody(100 * kib));
});

test('a refused machine leaves its network interface and disks as they were', async t => {
  const { arm, ok, grader } = await emulator(t, { GLOBALSTACK_STORED_RECORD_BYTES: String(64 * kib) }), version = '2024-03-01';
  const subnet = provider('Microsoft.Network/virtualNetworks/net/subnets/s'), nic = provider('Microsoft.Network/networkInterfaces/nic'), disk = provider('Microsoft.Compute/disks/data');
  await ok('PUT', provider('Microsoft.Network/virtualNetworks/net'), '2023-09-01', { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: [{ name: 's', properties: { addressPrefix: '10.0.0.0/24' } }] } });
  await ok('PUT', nic, '2023-09-01', { location: 'eastus', properties: { ipConfigurations: [{ name: 'c', properties: { subnet: { id: subnet } } }] } });
  await ok('PUT', disk, '2024-03-02', { location: 'eastus', properties: { diskSizeGB: 4, creationData: { createOption: 'Empty' } } });
  const machine = note => ({ location: 'eastus', properties: { note, hardwareProfile: { vmSize: 'Standard_B1s' }, osProfile: { computerName: 'vm', adminUsername: 'azureuser', linuxConfiguration: { disablePasswordAuthentication: true, ssh: { publicKeys: [{ path: '/home/azureuser/.ssh/authorized_keys', keyData: 'ssh-rsa AAAA' }] } } },
    storageProfile: { imageReference: { publisher: 'Canonical', offer: 'ubuntu-24_04-lts', sku: 'server', version: 'latest' }, dataDisks: [{ lun: 0, createOption: 'Attach', managedDisk: { id: disk } }] }, networkProfile: { networkInterfaces: [{ id: nic }] } } });
  const before = (await grader('/resources')).text, path = provider('Microsoft.Compute/virtualMachines/vm');
  assert.equal((await arm('PUT', path, version, machine('x'.repeat(60 * kib)))).status, 413);
  assert.equal((await grader('/resources')).text, before);
  const entry = (await grader('/activity')).json.entries.filter(item => item.phase === 'completion').at(-1);
  assert.deepEqual([entry.status, entry.written ?? [], entry.removed ?? []], [413, [], []]);
  await ok('PUT', path, version, machine('x'));
  assert.equal((await ok('GET', disk, '2024-03-02')).json.managedBy, path);
});

test('without the grader a write with too many tags leaves nothing beside it changed', async t => {
  const { arm, ok } = await emulator(t, { GLOBALSTACK_GRADER_PORT: 'off' }), version = '2023-09-01', tags = Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`t${index}`, 'v']));
  const subnet = provider('Microsoft.Network/virtualNetworks/net/subnets/s'), nic = provider('Microsoft.Network/networkInterfaces/nic');
  await ok('PUT', provider('Microsoft.Network/virtualNetworks/net'), version, { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: [{ name: 's', properties: { addressPrefix: '10.0.0.0/24' } }] } });
  await ok('PUT', nic, version, { location: 'eastus', properties: { ipConfigurations: [{ name: 'c', properties: { subnet: { id: subnet } } }] } });
  const machine = { location: 'eastus', tags, properties: { hardwareProfile: { vmSize: 'Standard_B1s' }, osProfile: { computerName: 'vm', adminUsername: 'azureuser', linuxConfiguration: { disablePasswordAuthentication: true, ssh: { publicKeys: [{ path: '/home/azureuser/.ssh/authorized_keys', keyData: 'ssh-rsa AAAA' }] } } },
    storageProfile: { imageReference: { publisher: 'Canonical', offer: 'ubuntu-24_04-lts', sku: 'server', version: 'latest' } }, networkProfile: { networkInterfaces: [{ id: nic }] } } };
  const refused = await arm('PUT', provider('Microsoft.Compute/virtualMachines/vm'), '2024-03-01', machine);
  assert.deepEqual([refused.status, refused.json.error.code], [400, 'TooManyTags']);
  assert.equal((await ok('GET', nic, version)).json.properties.virtualMachine, undefined);
  const managed = `/subscriptions/${subscriptionId}/resourceGroups/managed`;
  const workspace = await arm('PUT', provider('Microsoft.Databricks/workspaces/workspace'), '2023-02-01', { location: 'eastus', tags, sku: { name: 'premium' }, properties: { managedResourceGroupId: managed } });
  assert.deepEqual([workspace.status, workspace.json.error.code], [400, 'TooManyTags']);
  assert.equal((await arm('GET', managed, groups)).status, 404);
});

test('a tag merge matches names without regard to case', async t => {
  const { ok } = await emulator(t), scope = `${group}/providers/Microsoft.Resources/tags/default`;
  const change = async (operation, tags) => (await ok('PATCH', scope, groups, { operation, properties: { tags } })).json.properties.tags;
  const others = Object.fromEntries(Array.from({ length: 49 }, (_, index) => [`t${index}`, 'v']));
  await ok('PUT', group, groups, { location: 'eastus', tags: { ...others, Environment: 'a' } });
  assert.deepEqual(await change('Merge', { environment: 'b' }), { ...others, Environment: 'b' });
  const { t48, ...fewer } = others;
  await change('Replace', { ...fewer, Owner: 'a', owner: 'b' });
  assert.deepEqual(await change('Merge', { t0: 'v' }), { ...fewer, Owner: 'a', owner: 'b' });
  assert.deepEqual(await change('Merge', { Owner: 'c', extra: 'x' }), { ...fewer, Owner: 'c', extra: 'x' });
});

test('tags have the limits of Azure, with and without the grader', async t => {
  const tags = (count, name = 1, value = 1) => Object.fromEntries(Array.from({ length: count }, (_, index) => [String(index).padEnd(name, 'n'), 'v'.repeat(value)]));
  checkTags('Microsoft.Network/virtualNetworks', tags(50, 512, 256));
  checkTags('Microsoft.Storage/storageAccounts', tags(50, 128, 256));
  assert.throws(() => checkTags('Microsoft.Storage/storageAccounts', tags(1, 129)), /Following tag name '0n{127}'/);
  for (const settings of [{}, { GLOBALSTACK_GRADER_PORT: 'off' }]) {
    const { arm, ok } = await emulator(t, settings), scope = `${group}/providers/Microsoft.Resources/tags/default`;
    const code = async (...request) => { const answer = await arm(...request); assert.equal(answer.status, 400, answer.text); return answer.json.error.code; };
    await ok('PUT', group, groups, { location: 'eastus', tags: tags(50, 512, 256) });
    assert.equal(await code('PUT', group, groups, { location: 'eastus', tags: tags(51) }), 'TooManyTags');
    assert.equal(await code('PATCH', group, groups, { tags: tags(1, 513) }), 'InvalidTagNameLength');
    assert.equal(await code('PUT', account('one'), storage, accountBody(1, tags(1, 129))), 'InvalidTagNameLength');
    assert.equal(await code('PUT', account('one'), storage, accountBody(1, tags(1, 1, 257))), 'InvalidTagValueLength');
    // A merge is held to the limits as a whole.
    assert.equal(await code('PATCH', scope, groups, { operation: 'Merge', properties: { tags: { more: 'x' } } }), 'TooManyTags');
    assert.equal(await code('PATCH', scope, groups, { operation: 'Merge', properties: { tags: tags(150_000) } }), 'TooManyTags');
    assert.equal(Object.keys((await ok('GET', scope, groups)).json.properties.tags).length, 50);
    const failed = await arm('PUT', deploymentPath('tags'), groups, deployment(accountResource('tagged', 1, tags(51))));
    const saved = (await ok('GET', deploymentPath('tags'), groups)).json.properties;
    assert.deepEqual([failed.status, saved.provisioningState, saved.error.details[0].code], [201, 'Failed', 'TooManyTags']);
  }
});
