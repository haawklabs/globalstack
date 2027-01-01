import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { createGrader, graderSettings } from '../../../apps/emulator/grader.mjs';
import { createWorld } from '../../../apps/emulator/world.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';
import { replaceState } from '../../azure-control-plane/src/state-endpoint.mjs';
import { privateLinkPath } from '../../azure-data-plane/src/private-link-access.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { fixedClock } from '../../core/src/world-sources.mjs';

const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-links';
const network = name => `${group}/providers/Microsoft.Network/${name}`;
const vnet = network('virtualNetworks/net'), other = network('virtualNetworks/other'), zone = network('privateDnsZones/links.example'), link = `${zone}/virtualNetworkLinks/net`;
const providerRoute = { subscriptionId: group.split('/')[2], resourceGroupName: 'rg-links', providerNamespace: 'Microsoft.Network', typePath: 'virtualNetworks/net' };
const linkBody = (id = vnet) => ({ location: 'global', properties: { registrationEnabled: false, virtualNetwork: { id } } });
const versionOf = path => (/resourceGroups\/[^/]+$|\/deployments\//.test(path) ? '2022-09-01' : /privateDnsZones/i.test(path) ? '2020-06-01' : '2023-09-01');

async function fixture(t, maxRecordBytes) {
  let ahead = 0;
  const store = new ResourceStore({ maxRecordBytes, clock: { now: () => 1_800_000_000_000 + ahead } }), removed = [];
  const server = createArmServer({ store, onResourceDelete: ({ resource }) => { removed.push(resource.id); } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function call(method, path, body) {
    const response = await fetch(path.startsWith('/_') ? origin + path : path.startsWith('http') ? path : `${origin}${path}?api-version=${versionOf(path)}`, { method,
      headers: { authorization: `Bearer ${localIdentity.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  }
  const put = async (path, body) => { const result = await call('PUT', path, body); assert.ok(result.status < 300, `${path}: ${JSON.stringify(result.body)}`); };
  await put(group, { location: 'eastus' });
  for (const [id, prefix] of [[vnet, '10.0.0.0/16'], [other, '10.1.0.0/16']]) await put(id, { location: 'eastus', properties: { addressSpace: { addressPrefixes: [prefix] } } });
  await put(zone, { location: 'global' });
  const created = await call('PUT', link, linkBody());
  assert.equal(created.status, 202);
  const deploy = id => call('PUT', `${group}/providers/Microsoft.Resources/deployments/links`, { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [{ type: 'Microsoft.Network/privateDnsZones/virtualNetworkLinks', apiVersion: '2020-06-01', name: 'links.example/net', ...linkBody(id) }] } } });
  return { server, store, call, put, deploy, created, removed, wait: ms => { ahead += ms; } };
}

/** What a store holds, counted by loading a copy of it into an empty one. */
const walked = store => { const copy = new ResourceStore({ maxRecordBytes: Infinity }); restoreState(copy, serializeState(store)); return copy.records.used; };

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

test('an unusual group or link name does not change the polls of a link', async t => {
  const { call, put, store } = await fixture(t);
  const zones = ['operationStatuses', 'privateDnsOperationResults', 'gr%C3%BCn'].map(name => zone.replace('rg-links', name));
  for (const path of zones) {
    await put(path.split('/providers/')[0], { location: 'eastus' });
    await put(path, { location: 'global' });
  }
  const pending = store.resources.get(vnet.toLowerCase());
  const completeAll = t.mock.method(store, 'completeAsyncProvisioning');
  for (const path of [...zones.map(id => id + '/virtualNetworkLinks/net'), zone + '/virtualNetworkLinks/operationStatuses']) {
    const created = await call('PUT', path, linkBody(other));
    assert.equal(created.status, 202);
    assert.equal((await call('GET', created.headers.get('azure-asyncoperation'))).body.status, 'Succeeded');
    assert.deepEqual((await call('GET', created.headers.get('location'))).body, {});
    const change = (await call('PUT', path, linkBody(vnet))).headers.get('azure-asyncoperation');
    assert.equal((await call('GET', change.replace('gr%C3%BCn', 'GR%C3%9CN'))).body.status, 'Failed');
    assert.equal(pending.properties.provisioningState, 'Updating');
  }
  const bogus = `/subscriptions/${providerRoute.subscriptionId}/providers/Microsoft.Resources/operationStatuses/providers`;
  assert.equal((await call('GET', bogus)).status, 404);
  assert.equal(completeAll.mock.callCount(), 0);
});

test('operation polls accept a trailing slash and encoded route segments, and only the group of the operation', async t => {
  const { call } = await fixture(t);
  const create = await call('PUT', network('virtualNetworks/third'), {
    location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.2.0.0/16'] } },
  });
  const change = await call('PUT', link, linkBody(other)), added = await call('PUT', link + '2', linkBody(other));
  for (const { headers } of [change, added]) {
    const url = headers.get('azure-asyncoperation');
    assert.equal((await call('GET', url)).status, 200);
    assert.equal((await call('GET', url.replace('rg-links', 'rg-other'))).status, 404);
    assert.notEqual((await call('GET', url.replace('?', '/extra?'))).status, 200);
    for (const path of ['/providers', '/resourceGroups/rg-links/providers']) {
      assert.equal((await call('GET', url.replace(/\/resourceGroups.*OperationStatuses/, path + '/Microsoft.Resources/operationStatuses'))).status, 404);
    }
  }
  const dns = create.headers.get('azure-asyncoperation').replace('Microsoft.Resources/operationStatuses', 'Microsoft.Network/privateDnsOperationStatuses');
  for (const url of [dns, dns.replace('/providers/', '/resourceGroups/rg-links/providers/')]) assert.notEqual((await call('GET', url)).status, 200);
  for (const [write, status] of [[create, 'Succeeded'], [change, 'Failed']]) {
    const url = write.headers.get('azure-asyncoperation');
    for (const path of [url.replace('?', '/?'), url.replace(/perationStatuses/, '%70erationStatuses')]) {
      const poll = await call('GET', path);
      assert.equal(poll.status, 200);
      assert.equal(poll.body.status, status);
      if (status === 'Failed') assert.equal(poll.body.error.code, 'BadRequest');
    }
  }
});

test('tag limits reject link updates before accepting a network change', async t => {
  for (const limit of [undefined, 64000]) for (const id of [vnet, other]) {
    const { call, store } = await fixture(t, limit);
    const before = (await call('GET', link)).body;
    const count = store.asyncOperations.size;
    const response = await call('PUT', link, { ...linkBody(id), tags: { label: 'x'.repeat(257) } });
    assert.equal(response.status, 400);
    assert.equal(response.body.error.code, 'InvalidTagValueLength');
    assert.equal(response.headers.has('azure-asyncoperation'), false);
    assert.equal(store.asyncOperations.size, count);
    assert.deepEqual((await call('GET', link)).body, before);
  }
});

test('link changes must fit the same storage limit as ordinary updates', async t => {
  const { call, store } = await fixture(t, 64000);
  const before = (await call('GET', link)).body, record = () => JSON.stringify(store.resources.get(link.toLowerCase())), stored = record();
  for (const id of [vnet, other]) {
    const response = await call('PUT', link, { properties: { ...linkBody(id).properties, extra: 'x'.repeat(64000) }, location: 'global' });
    assert.equal(response.status, 413);
    assert.equal(response.headers.has('azure-asyncoperation'), false);
  }
  assert.equal((await call('PUT', link, linkBody(other))).status, 202);
  assert.equal(record(), stored);
  // The check makes the write and takes it back, also when it fails for another reason, before or after the record is stored.
  const count = store.asyncOperations.size;
  assert.equal((await call('PUT', link, { ...linkBody(other), identity: { type: { toString: 1 } } })).status, 500);
  const set = t.mock.method(store.resourceTimes, 'set', () => { throw new Error('failed after the record was stored'); });
  assert.equal((await call('PUT', link, linkBody(other))).status, 500);
  assert.equal(set.mock.callCount(), 1);
  set.mock.restore();
  assert.deepEqual([record(), store.asyncOperations.size, store.records.used], [stored, count, walked(store)]);
  assert.deepEqual((await call('GET', link)).body, before);
});

test('a network change and an ordinary update of a link meet the storage limit at the same size', async t => {
  const tags = Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`t${index}`, 'x'.repeat(250)]));
  const body = (id, size, more) => ({ ...linkBody(id), properties: { ...linkBody(id).properties, extra: 'x'.repeat(size), ...more } });
  // The largest body that fits, found from fresh stores. Tags are kept when left out, and a state in the body is replaced.
  const largest = async (id, more) => {
    const { call, store } = await fixture(t, 64000);
    await call('PUT', link, { ...linkBody(), tags });
    const stored = structuredClone(store.resources.get(link.toLowerCase()));
    let low = 0, high = 64000;
    while (high - low > 1) {
      const size = (low + high) >> 1, { status } = await call('PUT', link, body(id, size, more));
      assert.ok([202, 413].includes(status));
      if (status === 202) low = size; else high = size;
      store.resources.set(link.toLowerCase(), structuredClone(stored));
    }
    return low;
  };
  for (const more of [{}, { provisioningState: 'x'.repeat(45_000) }, { sku: { name: 'x'.repeat(5000) } }]) {
    const [ordinary, change] = [await largest(vnet, more), await largest(other, more)];
    assert.ok(ordinary > 1000 && ordinary < 63_000);
    // The names of the two networks differ in length by two characters.
    assert.ok(Math.abs(ordinary - change) <= 4, `${ordinary} and ${change}`);
  }
});

test('every write of a link and its deletion answer as recorded from Azure, with a shorter wait', async t => {
  const { call, wait } = await fixture(t), base = group + '/providers/Microsoft.Network/privateDnsOperation';
  for (const [method, path, body] of [['PUT', link + '2', linkBody()], ['PUT', link + '2', linkBody()], ['PUT', link + '2', { ...linkBody(), tags: { a: '1' } }], ['DELETE', link + '2']]) {
    const answer = await call(method, path, body);
    assert.deepEqual([answer.status, answer.body, answer.headers.get('retry-after')], [202, body ? {} : null, '1']);
    const [status, result] = ['azure-asyncoperation', 'location'].map(name => new URL(answer.headers.get(name)));
    const id = status.pathname.split('/').at(-1);
    assert.deepEqual([status.pathname, result.pathname], [`${base}Statuses/${id}`, `${base}Results/${id}`]);
    assert.deepEqual([status.search, result.search], ['?api-version=2020-06-01', '?api-version=2020-06-01']);
    wait(1000);
    for (const [url, end] of [[status, { status: 'Succeeded' }], [result, {}]]) {
      const poll = await call('GET', url.href);
      assert.deepEqual([poll.status, poll.body], [200, end]);
    }
    if (body?.tags) assert.deepEqual((await call('GET', path)).body.tags, body.tags);
  }
});

test('a link create succeeds and a network change fails without changing the link', async t => {
  const run = await fixture(t), { call, created, store } = run;
  assert.equal((await finish(run, created)).body.status, 'Succeeded');
  const before = (await call('GET', link)).body;
  assert.equal(before.properties.virtualNetwork.id, vnet);
  for (const body of [null, [], { properties: { virtualNetwork: { id: 1 } } }]) {
    assert.equal((await call('PUT', link, body)).status, 400);
  }
  const change = await call('PUT', link, linkBody(other));
  assert.equal(change.status, 202);
  const failed = await finish(run, change);
  assert.equal(failed.body.status, 'Failed');
  assert.deepEqual(failed.body.error, { code: 'BadRequest', message: 'Virtual network associated with the link cannot be changed.' });
  assert.deepEqual((await call('GET', change.headers.get('location'))).body, failed.body);
  assert.deepEqual((await call('GET', link)).body, before);
  assert.equal((await call('PUT', link, linkBody(vnet.toUpperCase()))).status, 202);
  for (let i = 0; i < 1100; i++) store.registerAsyncOperation(String(i), { providerRoute });
  const deletion = await call('DELETE', link);
  assert.deepEqual((await call('GET', change.headers.get('azure-asyncoperation'))).body, failed.body);
  assert.equal((await call('GET', link)).body.properties.provisioningState, 'Deleting');
  await finish(run, deletion);
  assert.deepEqual((await finish(run, change)).body, failed.body);
  const state = '/_globalstack/state';
  assert.equal((await call('PUT', state, (await call('GET', state)).body)).status, 200);
  assert.equal((await call('GET', change.headers.get('azure-asyncoperation'))).status, 404);
});

test('link operations wait for provisioning and keep their own terminal results', async t => {
  const { server, store, call, wait } = await fixture(t);
  t.mock.method(Date, 'now', () => store.clock.now());
  const error = { code: 'BadRequest', message: 'Provisioning failed.' };
  const path = link + '2';
  const polls = [];
  for (const failure of [null, error]) {
    server.prependOnceListener('request', req => {
      req.provisioningFault = () => ({ durationMs: 1000, error: failure });
    });
    const write = await call('PUT', path, linkBody(other));
    const poll = write.headers.get('azure-asyncoperation');
    assert.equal((await call('GET', poll)).body.status, 'InProgress');
    const repeated = await call('PUT', path, linkBody(other)), again = repeated.headers.get('azure-asyncoperation');
    for (const { headers } of [write, repeated]) {
      for (const name of ['azure-asyncoperation', 'location']) {
        const running = await call('GET', headers.get(name));
        assert.deepEqual([running.status, running.body.status, running.headers.get('retry-after')], [202, 'InProgress', headers.get('retry-after')]);
      }
      assert.equal(headers.get('retry-after'), '1');
    }
    const change = await call('PUT', path, linkBody(vnet));
    const rejected = await call('GET', change.headers.get('azure-asyncoperation'));
    assert.equal(rejected.body.status, 'Failed');
    assert.equal(rejected.body.error.code, 'BadRequest');
    wait(1000);
    const result = (await call('GET', poll)).body;
    assert.equal(result.status, failure ? 'Failed' : 'Succeeded');
    if (failure) assert.deepEqual(result.error, failure);
    polls.push([poll, result], [again, result]);
  }
  assert.equal((await call('DELETE', path)).status, 202);
  for (const [url, result] of polls) assert.deepEqual((await call('GET', url)).body, result);
  assert.equal((await call('GET', path)).body.properties.provisioningState, 'Deleting');
  wait(1000);
  for (let i = 0; i < 1000; i++) store.registerAsyncOperation(String(i), { providerRoute });
  for (const [url, result] of polls) {
    assert.deepEqual((await call('GET', url)).body, result);
  }
});

test('a repeated link write keeps the end of its own delay through a shorter one and a deletion', async t => {
  const { server, store, call, wait } = await fixture(t), path = link + '2';
  t.mock.method(Date, 'now', () => store.clock.now());
  const delayed = fault => { server.prependOnceListener('request', req => { req.provisioningFault = () => fault; }); return call('PUT', path, linkBody(other)); };
  const status = async ({ headers }) => (await call('GET', headers.get('azure-asyncoperation'))).body.status;
  await delayed({ durationMs: 60_000, error: { code: 'Refused', message: 'Provisioning failed.' } });
  const repeated = await call('PUT', path, linkBody(other)), shorter = await delayed({ durationMs: 1000 });
  wait(1000);
  assert.deepEqual([await status(repeated), await status(shorter)], ['InProgress', 'Succeeded']);
  assert.equal((await call('GET', path)).body.properties.provisioningState, 'Succeeded');
  wait(59_000);
  assert.deepEqual([await status(repeated), await status(shorter)], ['Failed', 'Succeeded']);
  assert.equal((await call('DELETE', path)).status, 202);
  assert.deepEqual([await status(repeated), await status(shorter)], ['Failed', 'Succeeded']);
  wait(1000);
  assert.equal((await call('GET', path)).status, 404);
  assert.deepEqual([await status(repeated), await status(shorter)], ['Failed', 'Succeeded']);
});

test('after 1000 failed link changes each poll completes only its own network', async t => {
  const run = await fixture(t), { call, store } = run;
  const change = await call('PUT', link, linkBody(other));
  const failed = await finish(run, change);
  assert.equal(failed.body.status, 'Failed');
  for (let i = 1; i < 1000; i++) store.registerAsyncOperation(String(i), { providerRoute, result: { operationError: failed.body.error } });

  const creates = [];
  for (let i = 2; i < 6; i++) {
    creates.push(await call('PUT', network(`virtualNetworks/net${i}`), {
      location: 'eastus', properties: { addressSpace: { addressPrefixes: [`10.${i}.0.0/16`] } },
    }));
  }
  const completeAll = t.mock.method(store, 'completeAsyncProvisioning');
  for (const create of creates) {
    const resource = store.resources.get(create.body.id.toLowerCase());
    assert.equal(resource.properties.provisioningState, 'Updating');
    assert.equal((await finish(run, create)).body.status, 'Succeeded');
    assert.equal(resource.properties.provisioningState, 'Succeeded');
  }
  assert.equal(completeAll.mock.callCount(), 0);
  assert.deepEqual((await finish(run, change)).body, failed.body);
  store.registerAsyncOperation('next', { providerRoute, result: { operationError: failed.body.error } });
  assert.deepEqual((await finish(run, change)).body, failed.body);
  for (let i = 1001; i < 10_000; i++) store.registerAsyncOperation(String(i), { providerRoute, result: { operationError: failed.body.error } });
  assert.deepEqual((await finish(run, change)).body, failed.body);
  store.registerAsyncOperation('overflow', { providerRoute, result: { operationError: failed.body.error } });
  assert.equal((await call('GET', change.headers.get('azure-asyncoperation'))).status, 404);
  assert.equal(store.asyncOperationStatus('next').status, 'Failed');
});

test('link creates do not push out the operation of another network resource', async t => {
  const run = await fixture(t), { call, store, created } = run;
  const create = (name, prefix) => call('PUT', network(`virtualNetworks/${name}`), {
    location: 'eastus', properties: { addressSpace: { addressPrefixes: [prefix] } } });
  const first = await create('first', '10.2.0.0/16'), second = await create('second', '10.3.0.0/16');
  const kept = store.asyncOperations.size;
  for (let i = 0; i < 20; i++) assert.equal((await call('PUT', `${zone}/virtualNetworkLinks/link${i}`, linkBody(other))).status, 202);
  assert.equal(store.asyncOperations.size, kept);
  assert.equal((await finish(run, first)).body.status, 'Succeeded');
  assert.equal(store.resources.get(second.body.id.toLowerCase()).properties.provisioningState, 'Updating');
  for (let i = 0; i < 1100; i++) store.registerAsyncOperation(String(i), { providerRoute });
  for (let i = 0; i < 2; i++) assert.equal((await finish(run, created)).body.status, 'Succeeded');
  assert.equal(store.resources.get(second.body.id.toLowerCase()).properties.provisioningState, 'Updating');
});

test('private DNS records have stable etags and only records report isAutoRegistered', async t => {
  const { call, put, store, wait } = await fixture(t);
  const path = `${zone}/A/api`;
  const write = (TTL, metadata = { a: 'one', b: 'two' }, tags) => put(path, { tags, properties: { TTL, metadata, ARecords: [{ ipv4Address: '10.0.0.4' }] } });
  await write(60);
  const first = (await call('GET', path)).body;
  assert.ok(first.etag);
  assert.equal(first.properties.isAutoRegistered, false);
  assert.equal((await call('GET', path)).body.etag, first.etag);
  await write(60, { b: 'two', a: 'one' });
  assert.equal((await call('GET', path)).body.etag, first.etag);
  await write(120);
  const updated = (await call('GET', path)).body;
  assert.ok(updated.etag);
  assert.notEqual(updated.etag, first.etag);
  await write(120, undefined, { env: 'abc' });
  const tagged = (await call('GET', path)).body;
  await write(120, undefined, { env: 'def' });
  const changed = (await call('GET', path)).body;
  assert.equal(changed.tags.env, 'def');
  assert.notEqual(changed.etag, tagged.etag);
  store.holdProvisioning({ ...providerRoute, typePath: 'privateDnsZones/links.example/A/api' },
    { state: 'Updating', until: store.clock.now() + 1000 });
  wait(1000);
  const settled = (await call('GET', path)).body;
  assert.equal(settled.properties.provisioningState, 'Succeeded');
  assert.deepEqual((await call('GET', path)).body, settled);
  assert.equal((await call('GET', link)).body.properties.isAutoRegistered, undefined);
});

test('a link is deleted when its operation ends', async t => {
  const run = await fixture(t), { call, removed, wait } = run;
  const accepted = await call('DELETE', link);
  assert.deepEqual([accepted.status, accepted.body], [202, null]);
  assert.ok(accepted.headers.get('location'));
  assert.ok(Number(accepted.headers.get('retry-after')) > 0);
  const result = await call('GET', accepted.headers.get('location'));
  assert.deepEqual([result.status, result.headers.get('retry-after')], [202, accepted.headers.get('retry-after')]);
  const running = await call('GET', accepted.headers.get('azure-asyncoperation'));
  assert.deepEqual([running.status, running.body, running.headers.get('retry-after')], [202, { status: 'InProgress' }, accepted.headers.get('retry-after')]);
  // Only the clock ends it, not the number of reads.
  for (let count = 0; count < 4; count += 1) {
    const read = await call('GET', link);
    assert.deepEqual([read.status, read.body.properties.provisioningState, read.body.properties.virtualNetwork.id], [200, 'Deleting', vnet]);
  }
  assert.equal((await call('GET', `${zone}/virtualNetworkLinks`)).body.value.length, 1);
  assert.deepEqual(removed, []);
  const ended = await finish(run, accepted);
  assert.deepEqual([ended.status, ended.body.status], [200, 'Succeeded']);
  const last = await call('GET', accepted.headers.get('location'));
  assert.deepEqual([last.status, last.body], [200, {}]);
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
  wait(999);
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
  const ended = ['Succeeded', 200], running = ['InProgress', 202];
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
    if (id === other) {
      const operations = await call('GET', `${put.body.id}/operations`);
      assert.equal(operations.body.value[0].properties.statusMessage.error.code, 'BadRequest');
      assert.equal((await call('GET', put.body.id)).body.properties.error.details[0].code, 'ResourceDeploymentFailure');
    }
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
  put(blobZone, 'Microsoft.Network/privateDnsZones', {});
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
