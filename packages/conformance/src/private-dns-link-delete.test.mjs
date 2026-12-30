import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { createGrader, graderSettings } from '../../../apps/emulator/grader.mjs';
import { createWorld } from '../../../apps/emulator/world.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { replaceState } from '../../azure-control-plane/src/state-endpoint.mjs';
import { privateLinkPath } from '../../azure-data-plane/src/private-link-access.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { serializeState } from '../../core/src/state-format.mjs';
import { fixedClock } from '../../core/src/world-sources.mjs';

const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-links';
const network = name => `${group}/providers/Microsoft.Network/${name}`;
const vnet = network('virtualNetworks/net'), other = network('virtualNetworks/other'), zone = network('privateDnsZones/links.example'), link = `${zone}/virtualNetworkLinks/net`;
const linkBody = (id = vnet) => ({ location: 'global', properties: { registrationEnabled: false, virtualNetwork: { id } } });
const versionOf = path => (/resourceGroups\/[^/]+$|\/deployments\//.test(path) ? '2022-09-01' : /privateDnsZones/i.test(path) ? '2020-06-01' : '2023-09-01');

async function fixture(t) {
  let ahead = 0;
  const store = new ResourceStore({ clock: { now: () => 1_800_000_000_000 + ahead } }), removed = [];
  const server = createArmServer({ store, onResourceDelete: ({ resource }) => { removed.push(resource.id); } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function call(method, path, body) {
    const response = await fetch(path.startsWith('/_') ? origin + path : path.startsWith('http') ? path : `${origin}${path}?api-version=${versionOf(path)}`, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  }
  const put = async (path, body) => { const result = await call('PUT', path, body); assert.ok(result.status < 300, `${path}: ${JSON.stringify(result.body)}`); };
  await put(group, { location: 'eastus' });
  for (const [id, prefix] of [[vnet, '10.0.0.0/16'], [other, '10.1.0.0/16']]) await put(id, { location: 'eastus', properties: { addressSpace: { addressPrefixes: [prefix] } } });
  await put(zone, { location: 'global' });
  await put(link, linkBody());
  const deploy = id => call('PUT', `${group}/providers/Microsoft.Resources/deployments/links`, { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [{ type: 'Microsoft.Network/privateDnsZones/virtualNetworkLinks', apiVersion: '2020-06-01', name: 'links.example/net', ...linkBody(id) }] } } });
  return { store, call, put, deploy, removed, wait: ms => { ahead += ms; } };
}

/** Waits as a client does: by the Retry-After of each answer. */
async function finish({ call, wait }, accepted) {
  const url = accepted.headers.get('azure-asyncoperation');
  let answer = accepted;
  for (let count = 0; count < 5; count += 1) {
    wait(1000 * Number(answer.headers.get('retry-after')));
    answer = await call('GET', url);
    if (answer.body.status !== 'InProgress') return answer;
  }
  throw new Error('the operation did not end');
}

test('a link is deleted when its operation ends', async t => {
  const run = await fixture(t), { call, removed, wait } = run;
  const accepted = await call('DELETE', link);
  assert.deepEqual([accepted.status, accepted.body], [202, null]);
  assert.ok(accepted.headers.get('location'));
  assert.ok(Number(accepted.headers.get('retry-after')) > 0);
  const result = await call('GET', accepted.headers.get('location'));
  assert.deepEqual([result.status, result.headers.get('retry-after'), result.headers.get('location')], [202, accepted.headers.get('retry-after'), accepted.headers.get('location')]);
  const running = await call('GET', accepted.headers.get('azure-asyncoperation'));
  assert.deepEqual([running.status, running.body.status, running.headers.get('retry-after')], [200, 'InProgress', accepted.headers.get('retry-after')]);
  // Only the clock ends it, not the number of reads.
  for (let count = 0; count < 4; count += 1) {
    const read = await call('GET', link);
    assert.deepEqual([read.status, read.body.properties.provisioningState, read.body.properties.virtualNetwork.id], [200, 'Deleting', vnet]);
  }
  assert.equal((await call('GET', `${zone}/virtualNetworkLinks`)).body.value.length, 1);
  assert.deepEqual(removed, []);
  const ended = await finish(run, accepted);
  assert.deepEqual([ended.status, ended.body.status], [200, 'Succeeded']);
  assert.equal((await call('GET', accepted.headers.get('location'))).status, 204);
  assert.equal((await call('GET', link)).status, 404);
  assert.deepEqual(removed, [link]);
  const missing = await call('DELETE', link);
  assert.deepEqual([missing.status, missing.headers.get('azure-asyncoperation')], [204, null]);
  wait(60_000);
  assert.equal((await call('GET', accepted.headers.get('azure-asyncoperation'))).body.status, 'Succeeded');
});

test('a second delete does not extend the first, and removes the link once', async t => {
  const run = await fixture(t), { call, wait, removed } = run;
  const first = await call('DELETE', link);
  wait(1000 * Number(first.headers.get('retry-after')) - 1);
  const second = await call('DELETE', link.replace('/net', '/NET'));
  assert.equal(second.status, 202);
  wait(1);
  for (const { headers } of [first, second]) assert.equal((await call('GET', headers.get('azure-asyncoperation'))).body.status, 'Succeeded');
  assert.equal((await call('GET', link)).status, 404);
  assert.deepEqual(removed, [link]);
});

test('an ended delete does not run again with a later one, however it ended', async t => {
  const { store, call, put, wait } = await fixture(t), state = '/_globalstack/state';
  const polled = async ({ headers }) => [(await call('GET', headers.get('azure-asyncoperation'))).body.status, (await call('GET', headers.get('location'))).status];
  const ended = ['Succeeded', 204], running = ['InProgress', 202];
  const linkAgain = async () => {
    await put(group, { location: 'eastus' });
    await put(vnet, { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] } } });
    await put(zone, { location: 'global' });
    await put(link, linkBody());
  };
  const before = (await call('GET', state)).body;
  const ends = {
    'its time': () => wait(1000),
    'endDeletions': () => store.endDeletions(),
    'its group': async () => assert.equal((await call('DELETE', group)).status, 202),
    'a loaded state': async () => assert.equal((await call('PUT', state, before)).status, 200),
    'its time, then its zone': async () => { wait(1000); assert.ok((await call('DELETE', zone)).status < 300); },
  };
  for (const [name, end] of Object.entries(ends)) {
    const first = await call('DELETE', link), repeated = await call('DELETE', link);
    // A refused delete of the zone ends nothing.
    assert.equal((await call('DELETE', zone)).status, 409, name);
    for (const each of [first, repeated]) assert.deepEqual(await polled(each), running, name);
    await end();
    for (const each of [first, repeated]) assert.deepEqual(await polled(each), ended, name);
    await linkAgain();
    const second = await call('DELETE', link);
    for (const each of [first, repeated]) assert.deepEqual(await polled(each), ended, name);
    assert.deepEqual(await polled(second), running, name);
    wait(1000);
    assert.deepEqual(await polled(second), ended, name);
    await linkAgain();
  }
});

test('a link is written again only after its delete has ended', async t => {
  const run = await fixture(t), { call, put, deploy, wait } = run;
  const accepted = await call('DELETE', link);
  assert.equal((await call('PUT', link, linkBody())).status, 409);
  assert.equal((await call('PUT', link, linkBody(other))).status, 409);
  for (const id of [vnet, other]) {
    const put = await deploy(id);
    assert.equal((await call('GET', put.headers.get('azure-asyncoperation'))).body.status, 'Failed', id);
  }
  await finish(run, accepted);
  assert.equal((await deploy(other)).body.properties.provisioningState, 'Succeeded');
  wait(60_000);
  const { body } = await call('GET', link);
  assert.deepEqual([body.properties.virtualNetwork.id, body.properties.provisioningState], [other, 'Succeeded']);
  await finish(run, await call('DELETE', link));
  await put(link, linkBody());
});

test('a zone keeps its 409 until the link is gone, and its group can go at any time', async t => {
  const run = await fixture(t), { call, put, removed, wait } = run;
  const accepted = await call('DELETE', link);
  const refused = await call('DELETE', zone);
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'CannotDeleteResource']);
  await finish(run, accepted);
  assert.ok((await call('DELETE', zone)).status < 300);
  await put(zone, { location: 'global' });
  await put(link, linkBody());
  await call('DELETE', link);
  assert.ok((await call('DELETE', group)).status < 300);
  removed.length = 0;
  await put(group, { location: 'eastus' });
  await put(vnet, { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] } } });
  await put(zone, { location: 'global' });
  await put(link, linkBody());
  wait(60_000);
  assert.equal((await call('GET', link)).status, 200, 'the old delete does not reach the new link');
  assert.deepEqual(removed, []);
});

test('a saved state has the delete finished, and a loaded one has none running', async t => {
  const { call, wait } = await fixture(t), state = '/_globalstack/state';
  const before = (await call('GET', state)).body;
  await call('DELETE', link);
  const during = (await call('GET', state)).body;
  for (const section of ['resources', 'resourceTimes']) assert.equal(during[section].some(({ key }) => key === link.toLowerCase()), false, section);
  assert.equal((await call('GET', link)).status, 200, 'saving ends nothing');
  assert.equal((await call('PUT', state, before)).status, 200);
  wait(60_000);
  assert.deepEqual([(await call('GET', link)).status, (await call('GET', link)).body.properties.provisioningState], [200, 'Succeeded']);
  assert.equal((await call('PUT', state, during)).status, 200);
  assert.deepEqual([(await call('GET', link)).status, (await call('GET', zone)).status], [404, 200]);
});

/** Two worlds behind one listener and a grader, as the emulator has them. The clock moves only when told. */
async function graded(t) {
  const token = 'x'.repeat(40), clock = fixedClock(1_800_000_000_000), build = () => createWorld({ clock });
  const run = { clock, world: await build() };
  const replace = async (restartLog, saved) => {
    const old = run.world;
    restartLog();
    run.world = await build();
    if (saved) {
      await replaceState({ store: run.world.store, document: saved.document, onResourcePut: run.world.runtime.syncResource, onResourceDelete: run.world.runtime.unsyncResource });
      run.world.runtime.activityLogStore.records = saved.log;
    }
    grader.watch(run.world.store);
    await old.dispose();
    return { warnings: [] };
  };
  const grader = createGrader({ settings: graderSettings({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token }), store: () => run.world.store,
    reset: { notReset: () => [], run: replace },
    snapshots: { notCaptured: () => [], capture() {
      run.world.store.endDeletions();
      const data = Buffer.from(JSON.stringify({ document: serializeState(run.world.store), log: run.world.runtime.activityLogStore.records }));
      return { data, resources: 0 };
    }, restore: (data, restartLog) => replace(restartLog, JSON.parse(data)) } });
  const agent = http.createServer((req, res) => run.world.servers.arm.listeners('request')[0](req, res));
  grader.instrument('arm', agent);
  grader.watch(run.world.store);
  for (const server of [agent, grader.server]) {
    await once(server.listen(0, '127.0.0.1'), 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
  }
  t.after(() => run.world.dispose());
  const send = async (server, bearer, method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await response.text();
    assert.ok(response.ok || response.status === 404, `${method} ${path}: ${response.status} ${text}`);
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  run.arm = (method, path, body) => send(agent, 'globalstack-local-token', method, `${path}?api-version=${versionOf(path)}`, body);
  run.grader = (method, path) => send(grader.server, token, method, `/grader/v1/${path}`);
  run.entries = async () => (await run.grader('GET', 'activity')).body.entries;
  run.dns = () => run.world.runtime.dnsRegistry.resolvePrivateDns({ fqdn: 'api.links.example', vnetId: vnet }).status;
  run.azureLog = () => run.world.runtime.activityLogStore.records.filter(item => item.resourceId === link).map(item => item.operationName.split('/').at(-1));
  run.seed = async () => {
    await run.arm('PUT', group, { location: 'eastus' });
    await run.arm('PUT', vnet, { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] } } });
    await run.arm('PUT', zone, { location: 'global' });
    await run.arm('PUT', `${zone}/A/api`, { properties: { TTL: 60, ARecords: [{ ipv4Address: '10.0.0.4' }] } });
    await run.arm('PUT', link, linkBody());
    assert.equal(run.dns(), 'NOERROR');
  };
  await run.seed();
  return run;
}
const removals = entries => entries.filter(entry => entry.removed?.length).map(entry => [entry.phase, entry.arrival, entry.removed]);
const deletes = entries => entries.filter(entry => entry.phase === 'arrival' && entry.method === 'DELETE').map(entry => entry.seq);

test('readers without a management request see the end of a delete by the clock of the store', async t => {
  const run = await graded(t);
  await run.arm('DELETE', link);
  // Longer than the delete takes, on a clock that stands still.
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(run.dns(), 'NOERROR');
  assert.deepEqual(removals(await run.entries()), []);
  run.clock.advance(1000);
  assert.equal(run.dns(), 'NXDOMAIN');
  assert.equal(run.world.store.resources.has(link.toLowerCase()), false);

  await run.arm('PUT', link, linkBody());
  await run.arm('DELETE', link);
  run.clock.advance(1000);
  const entries = await run.entries();
  assert.deepEqual(removals(entries), deletes(entries).map(seq => ['marker', seq, [link]]), 'reading the log is enough');
});

test('a private endpoint stops resolving through a link when its delete ends', () => {
  const clock = fixedClock(1_800_000_000_000), store = new ResourceStore({ clock });
  const at = path => `${group}/providers/${path}`, blobZone = at('Microsoft.Network/privateDnsZones/privatelink.blob.core.windows.net');
  const blobLink = `${blobZone}/virtualNetworkLinks/net`, endpoint = at('Microsoft.Network/privateEndpoints/pe'), account = at('Microsoft.Storage/storageAccounts/acct'), app = at('Microsoft.Web/sites/app');
  const put = (id, type, properties) => store.resources.set(id.toLowerCase(), { id, name: id.split('/').at(-1), type, properties });
  put(vnet, 'Microsoft.Network/virtualNetworks', {});
  put(app, 'Microsoft.Web/sites', { virtualNetworkSubnetId: `${vnet}/subnets/apps` });
  put(endpoint, 'Microsoft.Network/privateEndpoints', { subnet: { id: `${vnet}/subnets/pe` }, privateLinkServiceConnections: [{ properties: { privateLinkServiceId: account, groupIds: ['blob'] } }] });
  put(`${endpoint}/privateDnsZoneGroups/default`, 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups', { privateDnsZoneConfigs: [{ properties: { privateDnsZoneId: blobZone } }] });
  put(blobLink, 'Microsoft.Network/privateDnsZones/virtualNetworkLinks', { virtualNetwork: { id: vnet } });
  const route = { subscriptionId: group.split('/')[2], resourceGroupName: 'rg-links', providerNamespace: 'Microsoft.Network', typePath: blobLink.split('Microsoft.Network/')[1] };
  store.holdDeletion(route, { until: clock.now() + 1000, remove: () => store.deleteResource(route) });
  const path = () => privateLinkPath(store, { callerResourceId: app, targetResourceId: account, groupId: 'blob', hostname: 'acct.blob.core.windows.net' });
  assert.deepEqual(path(), { private: true });
  clock.advance(1000);
  assert.deepEqual(path(), { private: false, reason: 'private-dns-not-linked' });
});

test('a removal that another request brings about belongs to the delete', async t => {
  const run = await graded(t);
  await run.arm('DELETE', link);
  run.clock.advance(1000);
  await run.arm('PUT', other, { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.1.0.0/16'] } } });
  const entries = await run.entries(), [seq] = deletes(entries);
  assert.deepEqual(removals(entries), [['marker', seq, [link]]]);
  const { written, removed } = entries.findLast(entry => entry.phase === 'completion');
  assert.deepEqual([written, removed], [[other], []]);
});

test('a snapshot taken during a delete holds its end, in the state, in DNS and in both logs', async t => {
  const run = await graded(t);
  await run.arm('DELETE', link);
  assert.equal(run.dns(), 'NOERROR');
  await run.grader('PUT', 'snapshots/during');
  // The clock has not moved: the snapshot ended the delete, and the running state says so too.
  assert.equal(run.dns(), 'NXDOMAIN');
  const entries = await run.entries();
  assert.deepEqual(removals(entries), [['marker', deletes(entries)[0], [link]]]);
  assert.deepEqual(run.azureLog(), ['write', 'delete']);
  await run.arm('PUT', link, linkBody());
  await run.grader('POST', 'snapshots/during/restore');
  assert.equal((await run.arm('GET', link)).status, 404);
  assert.equal(run.dns(), 'NXDOMAIN');
  assert.deepEqual(run.azureLog().slice(0, 2), ['write', 'delete']);
  assert.deepEqual(removals(await run.entries()), []);
  await run.arm('PUT', link, linkBody());
  run.clock.advance(60_000);
  assert.deepEqual([(await run.arm('GET', link)).status, run.dns()], [200, 'NOERROR']);
});

test('a reset during a delete leaves nothing of it', async t => {
  const run = await graded(t);
  await run.arm('DELETE', link);
  await run.grader('POST', 'reset');
  assert.equal(run.dns(), 'NXDOMAIN');
  assert.equal(run.world.store.resources.size, 0);
  await run.seed();
  run.clock.advance(60_000);
  assert.deepEqual([(await run.arm('GET', link)).status, run.dns()], [200, 'NOERROR']);
  assert.deepEqual(removals(await run.entries()), []);
});
