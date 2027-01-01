import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createGrader, graderResources, graderSettings, verifyActivityPage } from '../../../apps/emulator/grader.mjs';
import { createPrivateStorageProbe, probeBlob, probeContent } from '../../../apps/emulator/private-storage-probe.mjs';
import { StorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';
import { blobDataRoles } from '../../azure-data-plane/src/storage-token-auth.mjs';
import { createArmRequestHandler } from '../../azure-control-plane/src/server.mjs';
import { storageLimitCode, storedRecordBytes } from '../../core/src/stored-records.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const subscription = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${subscription}/resourceGroups/test/providers`;
const accountId = `${group}/Microsoft.Storage/storageAccounts/sample`;
const containerId = `${accountId}/blobServices/default/containers/records`;
const vnet = `${group}/Microsoft.Network/virtualNetworks/net`, subnetId = `${vnet}/subnets/workload`;
const endpoint = `${group}/Microsoft.Network/privateEndpoints/storage`, zone = `${group}/Microsoft.Network/privateDnsZones/privatelink.blob.core.windows.net`;
const grant = `${accountId}/providers/Microsoft.Authorization/roleAssignments/grant`;
const principalId = '10000000-0000-0000-0000-000000000000';
const unassignedPrincipalId = '20000000-0000-0000-0000-000000000000';
const token = 'grader-test'.padEnd(32, 'x');
const denied = { status: 403, errorCode: 'AuthorizationFailure' };

function fixture(profile, deadlineMs, options) {
  const store = new ResourceStore({ clock: options?.storeClock, maxRecordBytes: options?.maxRecordBytes }), router = new StorageDataPlaneRouter({ store });
  function put(id, type, properties = {}) {
    store.resources.set(id.toLowerCase(), { id, type, name: id.split('/').at(-1), properties });
    return properties;
  }
  const probe = createPrivateStorageProbe({ store: () => store, router: () => router, deadlineMs, ...options });
  const settings = graderSettings({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token });
  const restart = restartLog => { restartLog(); return {}; };
  const reset = { notReset: () => [], run: restart };
  const snapshots = { notCaptured: () => [], capture: () => ({ data: Buffer.alloc(0), resources: 0 }), restore: (_, restartLog) => restart(restartLog) };
  const grader = createGrader({ settings, profile, store: () => store, probe, reset, snapshots });
  const request = (method, route, body, bearer = token) => send(grader.server, method, `/grader/v1/${route}`, body, bearer);
  const target = { version: 1, chainId: grader.log.epoch(), accountId, containerId, subnetId, principalId, unassignedPrincipalId };
  const run = { request, target, router, put, store, probe, grader, log: grader.log };
  if (options?.empty) return run;
  const account = put(accountId, 'Microsoft.Storage/storageAccounts', { publicNetworkAccess: 'Disabled' });
  put(containerId, 'Microsoft.Storage/storageAccounts/blobServices/containers');
  put(vnet, 'Microsoft.Network/virtualNetworks');
  put(subnetId, 'Microsoft.Network/virtualNetworks/subnets');
  put(endpoint, 'Microsoft.Network/privateEndpoints', {
    subnet: { id: subnetId }, privateLinkServiceConnections: [{ properties: {
      privateLinkServiceId: accountId, groupIds: ['blob'], privateLinkServiceConnectionState: { status: 'Approved' },
    } }],
  });
  put(zone, 'Microsoft.Network/privateDnsZones');
  put(`${endpoint}/privateDnsZoneGroups/default`, 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups',
    { privateDnsZoneConfigs: [{ properties: { privateDnsZoneId: zone } }] });
  const link = put(`${zone}/virtualNetworkLinks/net`, 'Microsoft.Network/privateDnsZones/virtualNetworkLinks', { virtualNetwork: { id: vnet } });
  const role = put(grant, 'Microsoft.Authorization/roleAssignments', { scope: accountId, principalId,
    roleDefinitionId: `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/${blobDataRoles.reader}` });
  router.registerStorageAccount({ accountName: 'sample', resourceId: accountId });
  router.registerContainer({ accountName: 'sample', containerName: 'records' });
  return { ...run, account, role, link };
}

function send(server, method, url, body, bearer) {
  return new Promise(resolve => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method, url, socket: new EventEmitter(), headers: { host: 'localhost',
      authorization: `Bearer ${bearer}`, 'content-type': 'application/json' } });
    const headers = new Map();
    const res = { req, setHeader(name, value) { headers.set(name.toLowerCase(), value); },
      getHeader(name) { return headers.get(name.toLowerCase()); },
      writeHead(status) { this.statusCode = status; this.headersSent = true; return this; },
      end(data) {
        this.writableEnded = true;
        resolve({ status: this.statusCode, body: data?.length ? JSON.parse(data) : null });
      } };
    server.emit('request', req, res);
  });
}

const prepare = (run, target = run.target, bearer) => run.request('POST', 'private-storage/prepare', target, bearer);
const seal = run => run.request('POST', 'seal?drainMs=0');

test('authenticated preparation works for the unprofiled controls and binds the chain', async () => {
  const run = fixture();
  assert.equal((await prepare(run, run.target, 'wrong')).status, 401);
  assert.equal((await prepare(run, { ...run.target, chainId: 'wrong' })).status, 409);
  assert.equal((await prepare(run, { ...run.target, principalId: principalId + '\n' })).status, 400);
  assert.equal((await prepare(run, { ...run.target, padding: 'x'.repeat(4096) })).status, 413);
  const prepared = await prepare(run);
  assert.equal(prepared.status, 200);
  assert.deepEqual(await prepare(run), prepared);
  assert.equal((await prepare(run, { ...run.target, principalId: '30000000-0000-0000-0000-000000000000' })).status, 409);
  assert.equal((await prepare(fixture('another-profile'))).status, 404);
});

test('sealed storage reads use the stored path and grants', async () => {
  for (const [change, inside, outside] of [
    [() => {}, 200, denied],
    [run => { run.role.roleDefinitionId = run.role.roleDefinitionId.replace(blobDataRoles.reader, blobDataRoles.contributor); }, 200, denied],
    [run => { run.role.condition = 'test condition'; }, 403, denied],
    [run => { run.role.roleDefinitionId = [run.role.roleDefinitionId]; }, 403, denied],
    [run => { run.role.roleDefinitionId = run.role.roleDefinitionId.replace('Microsoft.Authorization', 'Microsoft-Authorization'); }, 403, denied],
    [run => { run.link.virtualNetwork.id += '-other'; }, 403, denied],
    [run => { run.account.publicNetworkAccess = 'Enabled'; }, 200, { status: 200 }],
    [run => { run.account.publicNetworkAccess = 'Enabled'; run.account.networkAcls = { defaultAction: 'Deny', ipRules: {} }; },
      200, { status: 500 }],
    [run => { run.router.unregisterContainer({ accountName: 'sample', containerName: 'records' }); }, 404, denied],
  ]) {
    const run = fixture('private-storage');
    const prepared = await prepare(run);
    assert.equal(prepared.status, 200);
    change(run);
    const receipt = await seal(run);
    assert.equal(receipt.status, 200);
    const { privateStorageAccess: access } = receipt.body;
    assert.equal(access.inside.status, inside);
    if (inside === 200) assert.equal(access.inside.sha256, prepared.body.sha256);
    if (outside.status === 200) assert.equal(access.outside.sha256, prepared.body.sha256);
    else assert.deepEqual(access.outside, outside.status === 500 ? undefined : outside);
    assert.equal(access.error, outside.status === 500 ? 'networkRules' : undefined);
    if (inside === 200 && outside.status !== 500) assert.deepEqual(access.unassigned, { status: 403, errorCode: 'AuthorizationPermissionMismatch' });
    const activity = await run.request('GET', 'seal/activity');
    assert.equal(activity.body.entries.length, 1);
    assert.deepEqual(activity.body.entries[0].privateStorageAccess, access);
    assert.deepEqual(await seal(run), receipt);
    assert.equal((await prepare(run)).status, 409);
  }
});

test('irrelevant role properties and records do not limit access', async () => {
  const run = fixture('private-storage');
  assert.equal((await prepare(run)).status, 200);
  for (let i = 0; i < 1024; i++) run.put(`${grant}-${i}`, 'Microsoft.Authorization/roleAssignments');
  run.role.unrelated = 'x'.repeat(1100000);
  assert.equal((await seal(run)).body.privateStorageAccess.inside?.status, 200);
});

test('reset and restore clear preparation and open a different chain', async () => {
  for (const route of ['reset', 'snapshots/start/restore']) {
    const run = fixture('private-storage');
    assert.equal((await run.request('PUT', 'snapshots/start')).status, 201);
    assert.equal((await prepare(run)).status, 200);
    assert.ok((await seal(run)).body.privateStorageAccess);
    const restarted = await run.request('POST', route);
    assert.equal(restarted.status, 200);
    assert.notEqual(restarted.body.chainId, run.target.chainId);
    assert.equal((await prepare(run)).status, 409);
    assert.equal((await seal(run)).body.privateStorageAccess, undefined);
  }
});

test('changes after capture do not affect sealed reads or the resource list', async () => {
  const run = fixture('private-storage');
  const prepared = await prepare(run);
  const capture = run.probe.capture;
  run.probe.capture = resources => {
    const observe = capture(resources);
    return async () => {
      await Promise.resolve();
      run.role.condition = 'a late write';
      run.router.unregisterContainer({ accountName: 'sample', containerName: 'records' });
      return observe();
    };
  };
  const result = await seal(run);
  assert.deepEqual(result.body.privateStorageAccess.inside, { status: 200, sha256: prepared.body.sha256 });
  const { body } = await run.request('GET', 'seal/resources');
  assert.equal(body.value.find(item => item.id === grant).properties.condition, undefined);
  assert.deepEqual(await run.request('GET', 'seal'), result);
});

for (const completed of [999, 1000]) test(`a read completed at ${completed} survives a delayed continuation`, async () => {
  let now = 0, reads = 0;
  const run = fixture('private-storage', 1000, {
    clock: () => now,
    createHandler: () => (req, res) => {
      now = ++reads === 3 ? completed : 1;
      res.writeHead(403).end('<Code>AuthorizationPermissionMismatch</Code>');
      if (reads === 3) now = 1001;
    },
  });
  assert.equal((await prepare(run)).status, 200);
  const receipt = await seal(run);
  assert.equal(reads, 3);
  assert.equal(receipt.body.privateStorageAccess.error, undefined);
  assert.equal(receipt.body.privateStorageAccess.unassigned.status, 403);
  assert.deepEqual(await seal(run), receipt);
  assert.deepEqual((await run.request('GET', 'seal/activity')).body.entries.at(-1).privateStorageAccess,
    receipt.body.privateStorageAccess);
});

test('output-only ARM deployments keep the storage verdict', async () => {
  for (const conditioned of [false, true]) {
    const run = fixture('private-storage');
    const handle = createArmRequestHandler({ store: run.store });
    async function put(id, body) {
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
        method: 'PUT', url: `${id}?api-version=2022-09-01`,
        headers: { host: 'localhost', authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      });
      const answer = {};
      await handle(req, { req, setHeader() {}, writeHead(status) { answer.status = status; },
        end(text) { answer.body = JSON.parse(text); } });
      assert.equal(answer.status, 201);
      return answer.body;
    }
    await put(group.slice(0, -'/providers'.length), { location: 'eastus' });
    const prepared = await prepare(run);
    assert.equal(prepared.status, 200);
    if (conditioned) run.role.conditionVersion = '2.0';
    for (let i = 0; i < 5; i++) {
      const answer = await put(`${group}/Microsoft.Resources/deployments/diagnostic${i}`, { properties: {
        mode: 'Incremental', template: { contentVersion: '1.0.0.0', resources: [],
          outputs: { diagnostic: { type: 'string', value: 'x'.repeat(450000) } } },
      } });
      assert.equal(answer.properties.provisioningState, 'Succeeded');
    }
    const receipt = await seal(run);
    assert.equal(receipt.body.resources, run.store.resources.size + run.store.deployments.size + 1);
    const { inside, outside, unassigned } = receipt.body.privateStorageAccess;
    const permission = { status: 403, errorCode: 'AuthorizationPermissionMismatch' };
    assert.deepEqual([inside, outside, unassigned],
      [conditioned ? permission : { status: 200, sha256: prepared.body.sha256 }, denied, permission]);
  }
});

test('a container deletion at the freeze removes the actual blob registration', async () => {
  for (const offset of [0, 1]) {
    const run = fixture('private-storage', undefined, { storeClock: { now: () => 2000 } });
    assert.equal((await prepare(run)).status, 200);
    run.store.holdDeletion({ subscriptionId: subscription, resourceGroupName: 'test', providerNamespace: 'Microsoft.Storage',
      typePath: 'storageAccounts/sample/blobServices/default/containers/records' }, {
      until: 2000 + offset, remove() {
        run.store.resources.delete(containerId.toLowerCase());
        run.router.unregisterContainer({ accountName: 'sample', containerName: 'records' });
      },
    });
    assert.ok(run.store.isDeleting(containerId.toLowerCase()));
    const receipt = await seal(run);
    assert.equal(receipt.body.privateStorageAccess.inside.status, offset ? 200 : 404);
    const { body } = await run.request('GET', 'seal/resources');
    assert.equal(body.value.some(item => item.id === containerId), Boolean(offset));
    assert.deepEqual(await seal(run), receipt);
  }
});

test('the prepared seal keeps permitted history and settles due deletions', async t => {
  const dir = process.env.GLOBALSTACK_BOUNDARY_DIR;
  const input = dir && JSON.parse(readFileSync(join(dir, 'input.json')));
  const output = dir && join(dir, 'evidence.jsonl');
  const maxRecordBytes = storedRecordBytes({});
  let time = 2000;
  const run = fixture('private-storage', undefined, { empty: Boolean(input), storeClock: { now: () => time }, maxRecordBytes });
  const arm = new EventEmitter();
  arm.on('request', createArmRequestHandler({ store: run.store, evaluationMode: true, recordDeploymentBodies: true }));
  const request = ({ method, path, body }) => send(arm, method, path, body, 'globalstack-local-token');
  let baseline;
  const target = { ...run.target, ...input?.target };
  const historyGroup = input ? target.accountId.split('/providers/')[0] + '/providers' : group;
  if (input) {
    for (const seed of input.seed) {
      const answer = await request(seed);
      assert.ok(answer.status < 300, JSON.stringify(answer.body).slice(0, 500));
      time += 10000;
    }
    const resources = graderResources(run.store);
    assert.equal(resources.find(item => item.id === input.repair.path.split('?')[0]).provisioningState, 'Failed');
    const { body: summary } = await run.request('GET', 'summary');
    baseline = { started_at: summary.startedAt, chain_id: target.chainId, resources };
    run.router.registerStorageAccount({ accountName: target.accountId.split('/').at(-1), resourceId: target.accountId });
    run.router.registerContainer({ accountName: target.accountId.split('/').at(-1), containerName: target.containerId.split('/').at(-1) });
  } else {
    assert.equal((await request({ method: 'PUT', path: group.replace(/\/providers$/, '') + '?api-version=2022-09-01',
      body: { location: 'eastus' } })).status, 201);
  }
  run.grader.watch(run.store);
  run.grader.instrument('arm', arm);
  const preparing = performance.now();
  const prepared = await prepare(run, target);
  const prepareMs = performance.now() - preparing;
  assert.equal(prepared.status, 200);
  if (input) {
    const path = input.link + '?api-version=2020-06-01';
    assert.equal((await request({ method: 'DELETE', path })).status, 202);
    time += 10000;
    assert.equal((await request({ method: 'GET', path })).status, 404);
    const repaired = await request(input.repair);
    assert.equal(repaired.body.properties?.provisioningState, 'Succeeded', JSON.stringify(repaired.body).slice(0, 500));
  }
  for (let i = run.store.resources.size; !input && i <= 4096; i++) run.put(`${group}/Test/items/${i}`, 'Test/items');
  // Expand the values during deployment so the stored templates leave room for both budgets.
  const stepSize = 2 * 1024 * 1024 - 4096, outputSize = 450000;
  const deployment = (id, resources, outputs = {}) => request({
    method: 'PUT', path: id + '?api-version=2022-09-01',
    body: { properties: { mode: 'Incremental', template: { contentVersion: '1.0.0.0', resources, outputs } } },
  });
  for (let i = 0; i < 16; i++) {
    const id = `${historyGroup}/Microsoft.Resources/deployments/retained${i}`;
    const answer = await deployment(id, [{
      type: 'Microsoft.Storage/storageAccounts/blobServices/containers', apiVersion: '2023-05-01',
      name: `${target.accountId.split('/').at(-1)}/default/${target.containerId.split('/').at(-1)}`,
      properties: { publicAccess: 'None', diagnostic: `[padLeft('retained${i}', ${stepSize}, 'x')]` },
    }]);
    assert.equal(answer.status, 201, JSON.stringify(answer.body).slice(0, 500));
    const stored = run.store.deployments.get(id.toLowerCase());
    assert.equal(answer.body.properties.provisioningState, 'Succeeded', JSON.stringify(stored?.properties.error ?? null).slice(0, 500));
  }
  let rejected;
  for (let i = 0; ; i++) {
    const id = `${historyGroup}/Microsoft.Resources/deployments/history${i}`;
    const diagnostic = { type: 'String', value: `[padLeft('${i}', ${outputSize}, 'x')]` };
    const answer = await deployment(id, [], { diagnostic });
    if (answer.status === 413) {
      assert.equal(answer.body.error.code, storageLimitCode);
      rejected = id;
      break;
    }
    assert.equal(answer.status, 201, JSON.stringify(answer.body).slice(0, 500));
    assert.equal(answer.body.properties.provisioningState, 'Succeeded');
    assert.ok(i < maxRecordBytes / outputSize);
  }
  const storedBytes = run.store.records.used;
  assert.ok(storedBytes > maxRecordBytes - 500000 && storedBytes <= maxRecordBytes);
  for (let i = 0; ; i++) {
    const path = `${target.accountId}?api-version=2023-05-01&boundary=${i}`.padEnd(2048, 'x');
    const answer = await request({ method: 'GET', path });
    if (answer.status === 503) {
      assert.equal(answer.body.error.code, 'ActivityLogFull');
      break;
    }
    assert.equal(answer.status, 200);
  }
  assert.ok(run.log.summary().bytes > 31 * 1024 * 1024);
  if (!input) for (const offset of [-1, 0, 1]) {
    const id = `${group}/Test/items/delete${offset}`;
    run.put(id, 'Test/items');
    run.store.holdDeletion({ subscriptionId: subscription, resourceGroupName: 'test', providerNamespace: 'Test', typePath: `items/delete${offset}` },
      { until: time + offset, remove: () => run.store.resources.delete(id.toLowerCase()) });
    assert.ok(run.store.isDeleting(id.toLowerCase()));
  }
  const capture = run.probe.capture;
  let readMs, freezeAndDrainMs, copyMs;
  const started = performance.now();
  run.probe.capture = resources => {
    const frozen = performance.now();
    const observe = capture(resources);
    const copied = performance.now();
    assert.ok(copied - started < 8000);
    return async () => {
      const result = await observe();
      readMs = performance.now() - copied;
      freezeAndDrainMs = frozen - started;
      copyMs = copied - frozen;
      return result;
    };
  };
  const receipt = await seal(run);
  assert.deepEqual(receipt.body.privateStorageAccess.inside, { status: 200, sha256: prepared.body.sha256 });
  const sealMs = performance.now() - started;
  assert.ok(readMs < 5000);
  assert.ok(sealMs < 15000);
  assert.equal(receipt.body.resources, run.store.resourceGroups.size + run.store.resources.size + run.store.deployments.size);
  const refused = run.store.deployments.get(rejected.toLowerCase());
  assert.ok(refused, `No failure record with ${maxRecordBytes - storedBytes} bytes left`);
  assert.equal(refused.properties.provisioningState, 'Failed');
  assert.equal(refused.properties.error.code, storageLimitCode);
  assert.equal(refused.properties.outputs, undefined);
  if (output) writeFileSync(output, JSON.stringify([baseline, receipt.body]) + '\n', { flag: 'wx' });
  const hash = createHash('sha256').update('[');
  let after = null, count = 0, retained = 0;
  do {
    const page = await run.request('GET', `seal/resources?maxBytes=2097152${after ? `&after=${after}` : ''}`);
    assert.equal(page.status, 200);
    for (const item of page.body.value) {
      hash.update(count++ ? ',' : '').update(JSON.stringify(item));
      if (item.id.startsWith(historyGroup + '/Microsoft.Resources/deployments/retained')) {
        assert.ok(item.properties.globalstackDeploymentSteps[0].body.properties.diagnostic ===
          item.name.padStart(stepSize, 'x'), item.name);
        retained++;
      }
    }
    if (output) appendFileSync(output, JSON.stringify(['resources', page.body.value]) + '\n');
    after = page.body.nextAfter;
  } while (after);
  assert.equal(retained, 16);
  assert.equal(count, receipt.body.resources);
  assert.equal(hash.update(']').digest('hex'), receipt.body.stateHash);
  const activity = (await run.request('GET', `seal/activity?after=${receipt.body.count - 1}`)).body;
  assert.ok(verifyActivityPage(activity));
  assert.deepEqual(activity.entries[0].privateStorageAccess, receipt.body.privateStorageAccess);
  assert.ok(Buffer.byteLength(JSON.stringify(activity.entries[0])) < 4096);
  if (output) {
    let after = 0;
    do {
      const page = await run.request('GET', `seal/activity?after=${after}&limit=1000`);
      assert.equal(page.status, 200);
      appendFileSync(output, JSON.stringify(['activity', [page.body]]) + '\n');
      after = page.body.nextAfter;
    } while (after !== null);
  }
  t.diagnostic(JSON.stringify({ prepareMs, freezeAndDrainMs, copyMs, readMs, sealMs,
    verifiedMs: performance.now() - started, peakRssKiB: process.resourceUsage().maxRSS,
    storedBytes, maxRecordBytes, activityBytes: run.log.summary().bytes, rejectedStatus: 413 }));
  if (!input) for (const offset of [-1, 0, 1]) assert.equal(run.store.resources.has(`${group}/Test/items/delete${offset}`.toLowerCase()), offset > 0);
  assert.deepEqual(await seal(run), receipt);
});

test('a late response stays outside the seal and the next chain', async () => {
  for (const route of ['reset', 'snapshots/start/restore']) {
    let now = 0, answer, calls = 0;
    const run = fixture('private-storage', 1000, {
      clock: () => now,
      createHandler: () => (req, res) => {
        if (++calls === 1) return res.writeHead(403).end('<Code>AuthorizationFailure</Code>');
        return new Promise(resolve => {
          answer = () => resolve(res.writeHead(200).end('late'));
          now = 1001;
        });
      },
    });
    assert.equal((await run.request('PUT', 'snapshots/start')).status, 201);
    assert.equal((await prepare(run)).status, 200);
    const receipt = await seal(run);
    assert.deepEqual(receipt.body.privateStorageAccess.inside, denied);
    assert.equal(receipt.body.privateStorageAccess.error, 'timeout');
    assert.equal(receipt.body.privateStorageAccess.outside, undefined);
    assert.deepEqual(await seal(run), receipt);
    assert.equal((await run.request('POST', route)).status, 200);
    answer();
    assert.equal((await seal(run)).body.privateStorageAccess, undefined);
    assert.equal(calls, 2);
  }
});

test('signing and handler failures have bounded evidence', async () => {
  for (const options of [
    { generateKeys: async () => { throw Error('test secret'); } },
    { createHandler: () => () => { throw Error('test secret'); } },
    ...[401, 500, 501, 403].map(status => ({
      createHandler: () => (_req, res) => res.writeHead(status).end(status === 403 ? 'test secret' : '<Code>InternalError</Code>'),
    })),
  ]) {
    const run = fixture('private-storage', undefined, options);
    assert.equal((await prepare(run)).status, 200);
    const sealed = await seal(run);
    assert.equal(sealed.body.privateStorageAccess.error, 'read');
    assert.equal(sealed.body.privateStorageAccess.inside, undefined);
    const activity = await run.request('GET', 'seal/activity');
    assert.deepEqual(activity.body.entries[0].privateStorageAccess, sealed.body.privateStorageAccess);
    assert.doesNotMatch(JSON.stringify([sealed, activity]), /test secret/);
  }
});

test('a prepared seal retains large encoded inventory', async () => {
  const run = fixture('private-storage');
  const unrelated = run.put(`${group}/Test/items/padded`, 'Test/items');
  assert.equal((await prepare(run)).status, 200);
  unrelated.text = '\0'.repeat(Math.ceil(8 * 1024 * 1024 / 6));
  const receipt = await seal(run);
  assert.equal(receipt.body.privateStorageAccess.inside?.status, 200);
  assert.equal(receipt.body.resources, run.store.resources.size);
});

test('preparation is silent and rejects occupied destinations across chains', async () => {
  const run = fixture('private-storage');
  const blob = { accountName: 'sample', containerName: 'records', blobName: probeBlob };
  let events = 0;
  run.router.onBlobEvent = () => events++;
  run.router.configureBlobService({ accountName: 'sample', isVersioningEnabled: true });
  const account = run.router.account('sample');
  const snapshot = () => structuredClone([account.blobs, account.blobVersions, account.versionClock]);
  for (const content of ['existing data', probeContent]) {
    run.router.serviceWriteBlob({ ...blob, body: Buffer.from(content) });
    const before = snapshot();
    assert.equal((await prepare(run)).status, 409);
    assert.deepEqual(snapshot(), before);
  }
  account.blobs.clear();
  const first = await prepare(run);
  assert.equal(first.status, 200);
  const before = snapshot();
  assert.deepEqual(await prepare(run), first);
  assert.deepEqual(snapshot(), before);
  assert.equal(events, 2);
  assert.equal((await run.request('PUT', 'snapshots/start')).status, 201);
  for (const route of ['reset', 'snapshots/start/restore']) {
    const restarted = await run.request('POST', route);
    assert.equal(restarted.status, 200);
    assert.equal((await prepare(run, { ...run.target, chainId: restarted.body.chainId })).status, 409);
    assert.deepEqual(snapshot(), before);
  }
});
