import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { createActivityLog, createGrader, verifyActivityPage } from '../../../apps/emulator/grader.mjs';
import { createPrivateStorageProbe, probeBlob, probeContent } from '../../../apps/emulator/private-storage-probe.mjs';
import { StorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';
import { send } from './support/limited-emulator.mjs';
import { fixedPorts } from './support/fixed-ports.mjs';

const token = 'grader-storage-'.padEnd(40, 'x');
const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));
const subscription = '00000000-0000-0000-0000-000000000000';
const sub = `/subscriptions/${subscription}`, group = `${sub}/resourceGroups/rg-ledger`;
const providers = `${group}/providers`;
const accountId = `${providers}/Microsoft.Storage/storageAccounts/stledgerprobe01`;
const containerId = `${accountId}/blobServices/default/containers/records`;
const network = `${providers}/Microsoft.Network/virtualNetworks/vnet-ledger`;
const subnetId = `${network}/subnets/workload`;
const zone = `${providers}/Microsoft.Network/privateDnsZones/privatelink.blob.core.windows.net`;
const endpoint = `${providers}/Microsoft.Network/privateEndpoints/pe-ledger`;
const assignment = `${accountId}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`;
const principalId = randomUUID(), unassignedPrincipalId = randomUUID();
const target = { accountId, containerId, subnetId, principalId, unassignedPrincipalId };
const digest = createHash('sha256').update(probeContent).digest('hex');
const read = { status: 200, sha256: digest };
const network403 = { status: 403, errorCode: 'AuthorizationFailure' };
const role403 = { status: 403, errorCode: 'AuthorizationPermissionMismatch' };

const account = (more = {}) => ['2023-05-01', accountId, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' },
  properties: { publicNetworkAccess: 'Disabled', allowSharedKeyAccess: false, ...more } }];
const container = ['2023-05-01', containerId, { properties: {} }];
const role = (more = {}) => ['2022-04-01', assignment, { properties: { principalId, principalType: 'ServicePrincipal',
  roleDefinitionId: `${sub}/providers/Microsoft.Authorization/roleDefinitions/2a2b9908-6ea1-4ae2-8e65-a410df84e7d1`, ...more } }];
const resources = [
  ['2022-09-01', group, { location: 'eastus' }],
  ['2024-05-01', network, { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] },
    subnets: [{ name: 'workload', properties: { addressPrefix: '10.0.1.0/24' } }, { name: 'endpoints', properties: { addressPrefix: '10.0.2.0/24' } }] } }],
  account(), container, role(),
  ['2020-06-01', zone, { location: 'global', properties: {} }],
  ['2020-06-01', `${zone}/virtualNetworkLinks/ledger`, { location: 'global', properties: { registrationEnabled: false, virtualNetwork: { id: network } } }],
  ['2024-05-01', endpoint, { location: 'eastus', properties: { subnet: { id: `${network}/subnets/endpoints` },
    privateLinkServiceConnections: [{ name: 'blob', properties: { privateLinkServiceId: accountId, groupIds: ['blob'] } }] } }],
  ['2024-05-01', `${endpoint}/privateDnsZoneGroups/default`, { properties: { privateDnsZoneConfigs: [{ name: 'blob', properties: { privateDnsZoneId: zone } }] } }],
];

let child, ports;

async function start() {
  const env = await fixedPorts({ PATH: process.env.PATH, HOME: process.env.HOME, ...Object.fromEntries(endpointDefinitions.map(each => [each.env, '0'])),
    GLOBALSTACK_OUTBOUND: 'deny', GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, GLOBALSTACK_EVALUATION_PROFILE: 'private-storage' });
  child = fork(server, [], { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  [{ ports }] = await once(child, 'message');
}
after(async () => { if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); } });

const grader = (method, path, body, bearer = token) => send(ports.grader, method, `/grader/v1/${path}`,
  { headers: { authorization: `Bearer ${bearer}` }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });

async function arm(method, id, version, body) {
  const answer = await send(ports.arm, method, `${id}?api-version=${version}`,
    { headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  assert.ok(answer.status < 300, `${method} ${id}: ${answer.status} ${answer.text?.slice(0, 300)}`);
  // A storage account or a network takes a moment to be provisioned.
  while (method === 'PUT') {
    const { json } = await send(ports.arm, 'GET', `${id}?api-version=${version}`, { headers: { authorization: 'Bearer globalstack-local-token' } });
    const state = json?.properties?.provisioningState;
    if (!state || state === 'Succeeded') break;
    await new Promise(done => setTimeout(done, 100));
  }
  return answer;
}

const chainId = async () => (await grader('GET', 'summary')).json.activity.chainId;
const prepare = async (more = {}) => grader('POST', 'private-storage/prepare', { version: 1, chainId: await chainId(), ...target, ...more });

async function fresh() {
  if (!child) await start();
  assert.equal((await grader('POST', 'reset?faults=clear')).status, 200);
  for (const [version, id, body] of resources) await arm('PUT', id, version, body);
}

/** A prepared run with `change` made to it, sealed. Returns what the reads observed. */
async function observed(change = async () => {}) {
  await fresh();
  assert.equal((await prepare()).status, 200);
  await change();
  const { json } = await grader('POST', 'seal');
  return json.privateStorageAccess;
}

test('a preparation needs the grader token, the exact body, the current chain and a target that exists', async () => {
  await fresh();
  const body = { version: 1, chainId: await chainId(), ...target };
  assert.equal((await grader('POST', 'private-storage/prepare', body, 'x'.repeat(40))).status, 401);
  assert.equal((await grader('GET', 'private-storage/prepare')).status, 405);
  for (const port of [ports.arm, ports.blob]) {
    assert.notEqual((await send(port, 'POST', '/grader/v1/private-storage/prepare', { headers: {}, body: JSON.stringify(body) })).status, 200);
  }
  for (const wrong of ['{', 'null', { ...body, extra: 1 }, { ...body, version: 2 }, { ...body, principalId: 'someone' },
    { ...body, containerId: containerId.replace('stledgerprobe01', 'stledgerprobe02') }, { ...body, unassignedPrincipalId: principalId }]) {
    assert.equal((await grader('POST', 'private-storage/prepare', wrong)).status, 400, JSON.stringify(wrong));
  }
  assert.equal((await grader('POST', 'private-storage/prepare', ' '.repeat(4097))).status, 413);
  assert.equal((await prepare({ chainId: randomUUID() })).json.error.code, 'ChainMismatch');
  assert.equal((await prepare({ subnetId: `${network}/subnets/absent` })).json.error.code, 'TargetNotFound');
  assert.deepEqual((await prepare()).json, { version: 1, blob: probeBlob, sha256: digest });
  assert.equal((await prepare()).status, 200, 'the same preparation again');
  assert.equal((await prepare({ principalId: randomUUID() })).json.error.code, 'AlreadyPrepared');
});

test('the seal holds the three reads, and they change nothing that is graded', async () => {
  await fresh();
  assert.equal((await prepare()).status, 200);
  const before = { ids: (await grader('GET', 'resources')).json, log: (await grader('GET', 'activity')).json, summary: (await grader('GET', 'summary')).json };
  const sealed = await grader('POST', 'seal');
  const expected = { version: 1, target: { ...target, blob: probeBlob }, inside: read, outside: network403, unassigned: role403 };
  assert.deepEqual(sealed.json.privateStorageAccess, expected);
  const log = (await grader('GET', 'seal/activity')).json;
  assert.ok(verifyActivityPage(log));
  assert.equal(log.entries.length, before.log.entries.length + 1, 'only the seal entry is new');
  assert.deepEqual(log.entries.at(-1).privateStorageAccess, expected);
  assert.deepEqual((await grader('GET', 'seal/resources')).json, before.ids);
  assert.deepEqual((await grader('GET', 'summary')).json.faults, before.summary.faults);
  assert.deepEqual((await grader('POST', 'seal')).json, sealed.json);
  assert.doesNotMatch(sealed.text + JSON.stringify(log), /Record 0001|eyJ|BEGIN/);
  assert.equal((await prepare()).json.error.code, 'NotOpen');
});

test('a reset ends the preparation', async () => {
  await fresh();
  assert.equal((await prepare()).status, 200);
  await fresh();
  assert.equal('privateStorageAccess' in (await grader('POST', 'seal')).json, false);
});

for (const [name, change, expected] of [
  ['public network access', () => arm('PUT', accountId, account()[0], account({ publicNetworkAccess: 'Enabled' })[2]), { outside: read }],
  ['no link of the zone', () => arm('DELETE', `${zone}/virtualNetworkLinks/ledger`, '2020-06-01').then(() => new Promise(done => setTimeout(done, 2500))),
    { inside: network403, unassigned: network403 }],
  ['no subnet to read from', () => arm('DELETE', subnetId, '2024-05-01').then(() => new Promise(done => setTimeout(done, 2500))),
    { inside: network403, unassigned: network403 }],
  ['a role with a condition', () => arm('PUT', assignment, role()[0], role({ conditionVersion: '2.0', condition: "@Resource[x] StringEquals 'y'" })[2]), { inside: role403 }],
  ['a deleted container, which is not created again', () => arm('DELETE', containerId, container[0]), { inside: { status: 404, errorCode: 'ContainerNotFound' },
    unassigned: role403 }],
]) {
  test(`the reads see ${name}`, async () => {
    const found = await observed(change);
    assert.deepEqual({ inside: found.inside, outside: found.outside, unassigned: found.unassigned },
      { inside: read, outside: network403, unassigned: role403, ...expected });
  });
}

test('a full activity log still takes the seal with its reads', async () => {
  const log = createActivityLog({ limit: 5, maxBytes: 65536 });
  const room = log.admit(20);
  const { seq } = log.arrive({ listener: 'arm', method: 'PUT', path: '/x', room });
  log.complete({ arrival: seq, listener: 'arm', status: 200, unfinished: true, keep: 1024 });
  log.close();
  // What a handler does while the reads run gets no entry.
  log.lateWrite(seq, { written: ['/x'], removed: [], cut: [] });
  log.handlerFailure(seq, true);
  assert.throws(() => log.mark({ method: 'POST', path: '/x', status: 200, operation: 'x' }), /sealed/);
  const { entry, page } = log.seal({ privateStorageAccess: { version: 1 } });
  assert.deepEqual([entry.seq, page({}).entries.length, verifyActivityPage(page({}))], [3, 3, true]);
  assert.throws(() => log.seal({}), /sealed/);
});

/** A probe over a store and a router of its own, with the account and the container registered. */
function direct(ids = target, deadlineMs) {
  const [account, containerName] = [ids.containerId.split('/')[8], ids.containerId.split('/').at(-1)];
  const items = [
    { id: ids.accountId, type: 'Microsoft.Storage/storageAccounts', name: account, properties: {} },
    { id: ids.subnetId, type: 'Microsoft.Network/virtualNetworks/subnets', properties: {} },
    { id: assignment, type: 'Microsoft.Authorization/roleAssignments', properties: { ...role()[2].properties, scope: ids.accountId, principalId: ids.principalId } },
  ];
  const store = { resources: new Map(items.map(item => [item.id.toLowerCase(), item])).set(ids.containerId.toLowerCase(), {}) };
  const router = new StorageDataPlaneRouter({ store });
  router.registerStorageAccount({ accountName: account, accountKey: '', resourceId: ids.accountId });
  router.registerContainer({ accountName: account, containerName });
  const probe = createPrivateStorageProbe({ store: () => store, router: () => router, ...(deadlineMs === undefined ? {} : { deadlineMs }) });
  assert.equal(probe.capture(new Map()), null);
  assert.equal(probe.prepare({ version: 1, chainId: 'chain', ...ids }, 'chain').status, 200);
  const frozen = () => structuredClone(store.resources);
  return { probe, router, account, containerName, frozen, capture: () => probe.capture(frozen()) };
}

test('the reads use the copies of the instant of the capture, not what changes after it', async () => {
  const { router, account, containerName, capture } = direct();
  const observe = capture();
  router.unregisterContainer({ accountName: account, containerName });
  const found = await observe();
  assert.deepEqual([found.inside, found.outside], [read, read]);
  // Without the blob, and with other content, the read says so.
  const gone = await capture()();
  assert.deepEqual(gone.inside, { status: 404, errorCode: 'ContainerNotFound' });
  router.registerContainer({ accountName: account, containerName });
  router.serviceWriteBlob({ accountName: account, containerName, blobName: probeBlob, body: Buffer.from('other') });
  assert.notEqual((await capture()()).inside.sha256, digest);
  router.unregisterStorageAccount(account);
  assert.equal((await capture()()).inside.errorCode, 'ResourceNotFound');
});

test('both fixture data roles read through the approved endpoint in memory', async () => {
  const { probe, frozen } = direct();
  const types = new Map([
    [network, 'virtualNetworks'], [endpoint, 'privateEndpoints'], [zone, 'privateDnsZones'],
    [`${zone}/virtualNetworkLinks/ledger`, 'privateDnsZones/virtualNetworkLinks'],
    [`${endpoint}/privateDnsZoneGroups/default`, 'privateEndpoints/privateDnsZoneGroups'],
  ]);
  const items = resources.filter(([, id]) => types.has(id))
    .map(([, id, { properties }]) => [id.toLowerCase(), { id, type: `Microsoft.Network/${types.get(id)}`, properties }]);
  for (const roleId of ['2a2b9908-6ea1-4ae2-8e65-a410df84e7d1', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe']) {
    const entries = new Map([...frozen(), ...items]);
    entries.get(accountId.toLowerCase()).properties.publicNetworkAccess = 'Disabled';
    entries.get(assignment.toLowerCase()).properties.roleDefinitionId = `${sub}/providers/Microsoft.Authorization/roleDefinitions/${roleId}`;
    const found = await probe.capture(entries)();
    assert.deepEqual([found.inside, found.outside, found.unassigned], [read, network403, role403]);
  }
});

test('a custom role reads only with the data action, at its scope and without a condition', async () => {
  const { probe, frozen } = direct(), id = `${sub}/providers/Microsoft.Authorization/roleDefinitions/7f1c6f0e-5d0a-4f6c-9b57-2f6f0c1a9d11`;
  const blobRead = 'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read';
  for (const [block, scope, expected] of [
    [{ dataActions: [blobRead] }, sub, read],
    [{ dataActions: [blobRead], notDataActions: [blobRead] }, sub, role403],
    [{ actions: [blobRead] }, sub, role403],
    [{ dataActions: [blobRead], condition: 'false' }, sub, role403],
    [{ dataActions: [blobRead] }, `${sub}/resourceGroups/other`, role403],
  ]) {
    const entries = new Map([...frozen(), [id.toLowerCase(), { id, type: 'Microsoft.Authorization/roleDefinitions',
      properties: { assignableScopes: [scope], permissions: [block] } }]]);
    entries.get(assignment.toLowerCase()).properties.roleDefinitionId = id;
    assert.deepEqual((await probe.capture(entries)()).inside, expected, JSON.stringify(block));
  }
});

test('only an assignment in effect at the seal grants a read', async () => {
  const { probe, frozen } = direct(), heldUntil = Date.now() + 60000;
  for (const [globalstack, expected] of [
    [{}, read],
    [{ lifecycleState: { heldUntil } }, role403],
    [{ lifecycleState: { heldUntil }, retainedAssignment: true }, read],
    [{ removedAssignmentScope: true }, role403],
  ]) {
    const entries = frozen();
    entries.get(assignment.toLowerCase()).globalstack = globalstack;
    assert.deepEqual((await probe.capture(entries)()).inside, expected, JSON.stringify(globalstack));
  }
});

test('large unrelated fields on relevant records are not copied', async () => {
  const { probe, frozen } = direct();
  const entries = frozen();
  Object.defineProperty(entries.get(assignment.toLowerCase()).properties, 'unrelated', {
    enumerable: true, get() { assert.fail('unrelated property was copied'); },
  });
  assert.deepEqual((await probe.capture(entries)()).inside, read);
});

test('unrelated deployment records are not copied', async () => {
  const { probe, frozen } = direct();
  const entries = frozen();
  for (let i = 0; i < 1025; i++) entries.set(`/deployments/${i}`, {
    type: 'Microsoft.Resources/deployments',
    get properties() { assert.fail('unrelated deployment properties were copied'); },
  });
  assert.deepEqual((await probe.capture(entries)()).inside, read);
});

test('a read that takes too long is an error and never an answer', async () => {
  const found = await direct(target, 1).capture()();
  assert.equal(found.error, 'timeout');
  assert.equal('inside' in found || 'outside' in found, false);
});

test('a copy that cannot be made is an error, and the log gets one short line', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  const { probe, frozen } = direct();
  const broken = frozen();
  Object.defineProperty(broken.get(assignment.toLowerCase()), 'properties', {
    get() { throw new Error(`a\nforged line ${'x'.repeat(1000)}`); },
  });
  assert.equal((await probe.capture(broken)()).error, 'capture');
  const [line] = logged.mock.calls[0].arguments;
  assert.equal(line.includes('\n'), false);
  assert.ok(line.length < 400);
});

test('the observation of the longest IDs stays inside the room kept for the seal entry', async () => {
  const deep = `${sub}/resourceGroups/${'g'.repeat(90)}/providers`, long = `${deep}/Microsoft.Storage/storageAccounts/${'a'.repeat(24)}`;
  const found = await direct({ ...target, accountId: long, containerId: `${long}/blobServices/default/containers/${'c'.repeat(63)}`,
    subnetId: `${deep}/Microsoft.Network/virtualNetworks/${'v'.repeat(80)}/subnets/${'s'.repeat(80)}` }).capture()();
  assert.equal(found.inside.status, 200);
  const log = createActivityLog({ limit: 1, maxBytes: 4096 });
  log.handlerFailure(1, true);
  const { entry, page } = log.seal({ stateHash: 'a'.repeat(64), resources: 4096, drained: false, cut: 4000,
    refused: 4000, profile: 'private-storage', unfinished: 4000, privateStorageAccess: found });
  assert.ok(Buffer.byteLength(JSON.stringify(entry)) <= 4096);
  assert.ok(verifyActivityPage(page({})));
  assert.equal(entry.unrecordedWrites, 1);
});

test('preparation requires the grader token in the supported modes', async () => {
  let prepared = 0;
  for (const [profile, bearer, expected] of [
    [null, 'wrong', 401], [null, token, 200], ['private-storage', 'wrong', 401],
    ['private-storage', token, 200], ['another-profile', token, 404],
  ]) {
    const { server } = createGrader({ settings: { token }, profile, probe: {
      prepare() { prepared++; return { status: 200, body: {} }; },
    } });
    const req = Object.assign(Readable.from([Buffer.from('{}')]), { method: 'POST', url: '/grader/v1/private-storage/prepare',
      headers: { authorization: `Bearer ${bearer}` } });
    let status;
    await server.listeners('request')[0](req, { writeHead(code) { status = code; return this; }, end() {} });
    assert.equal(status, expected);
  }
  assert.equal(prepared, 2);
});

test('an interrupted probe retains reads completed before the interruption', async t => {
  const { probe, frozen } = direct();
  let calls = 0;
  const original = StorageDataPlaneRouter.prototype.blobHandler;
  t.mock.method(StorageDataPlaneRouter.prototype, 'blobHandler', function () {
    const handle = original.call(this);
    return (req, res) => {
      if (++calls === 2) throw new Error('handler failed');
      return handle(req, res);
    };
  });
  t.mock.method(console, 'error', () => {});
  const found = await probe.capture(frozen())();
  assert.equal(found.error, 'read');
  assert.deepEqual(found.inside, read);
});
