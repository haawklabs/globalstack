import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { activityRequests, createActivityLog, createGrader, graderResources, graderSettings, verifyActivityPage } from '../../../apps/emulator/grader.mjs';
import { createWriteList } from '../../../apps/emulator/write-evidence.mjs';
import { sendArmInMemory } from '../../azure-control-plane/src/arm-memory-transport.mjs';
import { mayHandleSecrets, propertiesWithStepBodies, recordStepBodies } from '../../azure-control-plane/src/deployment-evidence.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { fixedPorts } from './support/fixed-ports.mjs';

const token = 'grader-evidence-'.padEnd(40, 'x');
const subscription = '/subscriptions/00000000-0000-0000-0000-000000000000';
const group = name => `${subscription}/resourceGroups/${name}`;
const account = (groupName, name) => `${group(groupName)}/providers/Microsoft.Storage/storageAccounts/${name}`;
const deployment = (groupName, name) => `${group(groupName)}/providers/Microsoft.Resources/deployments/${name}`;
const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));
const randomPorts = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const secret = () => ['Zebra', 7, 'mango', Date.now()].join('-');

async function call(port, method, path, { headers = {}, body } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { connection: 'close', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, headers: response.headers, text, json };
}

const armCall = port => (method, id, version, body) => call(port, method, `${id}?api-version=${version}`,
  { headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body });
const graderCall = port => (method, path, body) => call(port, method, `/grader/v1/${path}`, { headers: { authorization: `Bearer ${token}` }, body });

/** The log as requests, oldest first, and its markers. */
async function readLog(grader) {
  const page = (await grader('GET', 'activity?limit=10000')).json;
  assert.ok(verifyActivityPage(page));
  return { page, requests: activityRequests(page.entries).requests, markers: page.entries.filter(entry => entry.phase === 'marker') };
}
const last = async grader => (await readLog(grader)).requests.at(-1);
const sorted = list => [...list ?? []].sort();

async function start(t, env = {}) {
  const child = fork(server, [], { silent: true, env: await fixedPorts({ PATH: process.env.PATH, HOME: process.env.HOME, ...randomPorts, GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, ...env }) });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  child.stdout.resume();
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  const ready = await Promise.race([once(child, 'message').then(([message]) => message), exited.then(([code]) => ({ type: 'exit', code }))]);
  assert.equal(ready.type, 'ready', stderr);
  return { arm: armCall(ready.ports.arm), grader: graderCall(ready.ports.grader) };
}

/** A grader over a plain listener whose handler the test controls, and the store it watches. */
async function inProcess(t, handler, env = {}) {
  const context = { store: new ResourceStore() };
  const agent = http.createServer((req, res) => handler(req, res, context.store));
  const grader = createGrader({ settings: graderSettings({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, ...env }), store: () => context.store,
    reset: { notReset: () => [], run: async restartLog => {
      context.store.resourceGroups.set('left', { id: 'left' });
      restartLog();
      context.store = new ResourceStore();
      grader.watch(context.store);
      return { warnings: [] };
    } } });
  grader.instrument('arm', agent);
  grader.watch(context.store);
  for (const listener of [agent, grader.server]) {
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    t.after(() => { listener.close(); listener.closeAllConnections(); });
  }
  return { context, agent: (method, path) => call(agent.address().port, method, path), grader: graderCall(grader.server.address().port), port: agent.address().port };
}

const until = async check => {
  for (let attempt = 0; attempt < 200; attempt += 1) { if (await check()) return; await pause(10); }
  assert.fail('the condition was never met');
};

const storage = (name, extra = {}) => ({ type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01', name, location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, ...extra });
const template = (resources, extra = {}) => ({ $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources, ...extra });
/** A deployment whose second resource is refused once the first one exists. */
const failing = name => ({ properties: { mode: 'Incremental', template: template([storage(name), { type: 'Microsoft.Storage/storageAccounts/blobServices/containers', apiVersion: '2023-05-01',
  name: `${name}/custom/box`, properties: { publicAccess: 'None', metadata: { note: 'attempt' } }, dependsOn: [`[resourceId('Microsoft.Storage/storageAccounts', '${name}')]`] }]) } });

test('the grader records storage setting changes without their values', async () => {
  const store = new ResourceStore();
  const grader = createGrader({ store: () => store, settings: graderSettings({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token }) });
  const arm = createArmServer({ store, persist: false, evaluationMode: true });
  grader.watch(store);
  grader.instrument('arm', arm);
  const request = (method, path, body) => sendArmInMemory((req, res) => arm.emit('request', req, res), method, path, body,
    { authorization: 'Bearer globalstack-local-token' });
  const id = account('work', 'gswriteevidence'), path = `${id}?api-version=2023-05-01`;
  assert.equal((await request('PUT', `${group('work')}?api-version=2022-09-01`, { location: 'eastus' })).status, 201);
  const original = storage('gswriteevidence', { tags: { team: 'orders' } });
  assert.ok((await request('PUT', path, original)).status < 300);
  const tags = { ...original.tags, 'cost-center': '4410' };
  assert.ok((await request('PUT', path, { ...original, tags })).status < 300);
  const temporary = secret();
  const patch = (team, operation = 'Merge') => request('PATCH', `${id}/providers/Microsoft.Resources/tags/default?api-version=2021-04-01`,
    { operation, properties: { tags: { team } } });
  assert.equal((await patch(temporary, 'invalid')).status, 400);
  assert.equal((await patch(temporary)).status, 200);
  assert.equal((await patch(tags.team)).status, 200);
  const page = grader.log.page({});
  assert.ok(verifyActivityPage(page));
  const last = activityRequests(page.entries).requests.slice(-4);
  assert.deepEqual(last.map(entry => entry.storageOutsideCostCenter), [undefined, undefined, [id], [id]]);
  assert.ok(!JSON.stringify(page).includes(temporary));
});

test('a completion names what its request wrote and removed', { timeout: 240000 }, async t => {
  const { arm, grader } = await start(t);
  const expectWrites = async (written, removed = []) => {
    const request = await last(grader);
    assert.ok(Array.isArray(request.written) && Array.isArray(request.removed), request.path);
    assert.deepEqual([sorted(request.written), sorted(request.removed)], [sorted(written), sorted(removed)], `${request.method} ${request.path}`);
    return request;
  };
  for (const name of ['app', 'other']) assert.equal((await arm('PUT', group(name), '2022-09-01', { location: 'eastus' })).status, 201);
  await expectWrites([group('other')]);

  // Two network writes drop a subnet and put it back: the final state is the first one.
  const network = `${group('app')}/providers/Microsoft.Network/virtualNetworks/net`;
  const subnets = (...names) => ({ location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] },
    subnets: names.map(name => ({ name, properties: { addressPrefix: name === 'workload' ? '10.0.1.0/24' : '10.0.2.0/24' } })) } });
  for (const names of [['workload', 'data'], ['data'], ['workload', 'data']]) {
    const answer = await arm('PUT', network, '2023-09-01', subnets(...names));
    assert.ok(answer.status < 300, answer.text);
    const request = await last(grader);
    assert.ok(request.written.includes(network), JSON.stringify(request));
    assert.deepEqual(request.removed ?? [], names.length === 1 ? [`${network}/subnets/workload`] : []);
    assert.equal(request.written.includes(`${network}/subnets/workload`), names.length === 2);
  }

  // A read writes nothing, and neither does a refused request.
  await arm('GET', network, '2023-09-01');
  await expectWrites([]);
  assert.equal((await arm('PUT', account('missing', 'nowhere01'), '2023-05-01', { location: 'eastus' })).status, 404);
  await expectWrites([]);

  // A role assignment that is gone again, deleted under another spelling of its path.
  const assignment = `${group('app')}/providers/Microsoft.Authorization/roleAssignments/11111111-1111-4111-8111-111111111111`;
  const added = await arm('PUT', assignment, '2022-04-01', { properties: { principalId: '22222222-2222-4222-8222-222222222222', principalType: 'ServicePrincipal',
    roleDefinitionId: `${subscription}/providers/Microsoft.Authorization/roleDefinitions/8e3af657-a8ff-443c-a75c-2fe8c4bcb635` } });
  assert.equal(added.status, 201, added.text);
  const [stored] = (await expectWrites([(await last(grader)).written[0]])).written;
  assert.equal(stored.toLowerCase(), assignment.toLowerCase());
  assert.equal((await arm('DELETE', assignment.replace('resourceGroups/app', 'RESOURCEGROUPS/APP'), '2022-04-01')).status, 200);
  await expectWrites([], [stored]);

  const lock = `${group('other')}/providers/Microsoft.Authorization/locks/keep`;
  assert.equal((await arm('PUT', lock, '2020-05-01', { properties: { level: 'CanNotDelete' } })).status, 201);
  assert.match((await last(grader)).written.join(), /locks\/keep/i);
  assert.equal((await arm('DELETE', lock, '2020-05-01')).status, 200);
  assert.match((await last(grader)).removed.join(), /locks\/keep/i);

  const policy = `${subscription}/providers/Microsoft.Authorization/policyDefinitions/audit`;
  assert.equal((await arm('PUT', policy, '2021-06-01', { properties: { policyType: 'Custom', mode: 'All', policyRule: { if: { field: 'location', equals: 'nowhere' }, then: { effect: 'audit' } } } })).status, 201);
  assert.match((await last(grader)).written.join(), /policyDefinitions\/audit/i);

  // A nested deployment changes another group; a second write reverts it.
  const target = account('other', 'nestedstore01');
  assert.ok((await arm('PUT', target, '2023-05-01', { ...storage('nestedstore01'), tags: { stage: 'prod' } })).status < 300);
  const nested = await arm('PUT', deployment('app', 'outer'), '2022-09-01', { properties: { mode: 'Incremental', template: template([
    { type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name: 'inner', resourceGroup: 'other', properties: { mode: 'Incremental', template: template([storage('nestedstore01', { tags: { stage: 'changed' } })]) } },
  ]) } });
  assert.equal(nested.json.properties.provisioningState, 'Succeeded', nested.text);
  const outer = await last(grader);
  assert.ok(outer.written.includes(target) && outer.written.includes(deployment('app', 'outer')), JSON.stringify(outer));
  assert.ok((await arm('PUT', target, '2023-05-01', { ...storage('nestedstore01'), tags: { stage: 'prod' } })).status < 300);

  // Changes made in place count as writes.
  assert.equal((await arm('PATCH', `${target}/providers/Microsoft.Resources/tags/default`, '2021-04-01', { operation: 'Merge', properties: { tags: { more: 'yes' } } })).status, 200);
  await expectWrites([target]);

  // A deployment that fails half-way names what it had written.
  const failed = await arm('PUT', deployment('app', 'half'), '2022-09-01', failing('halfstore01'));
  assert.equal(failed.json.properties?.provisioningState, 'Accepted', failed.text);
  const { written } = await last(grader);
  assert.equal((await arm('GET', deployment('app', 'half'), '2022-09-01')).json.properties.provisioningState, 'Failed');
  assert.ok(written.includes(account('app', 'halfstore01')) && written.includes(deployment('app', 'half')));
  assert.ok(!written.some(id => id.includes('/containers/')), written.join());

  // Parallel deployments keep their writes apart.
  await Promise.all(['one', 'two', 'three'].map(name => arm('PUT', deployment('app', name), '2022-09-01', { properties: { mode: 'Incremental', template: template([storage(`${name}store01`)]) } })));
  for (const request of (await readLog(grader)).requests.slice(-3)) {
    const name = /deployments\/(\w+)/.exec(request.path)[1];
    assert.deepEqual(sorted(request.written), sorted([deployment('app', name), account('app', `${name}store01`)]));
  }

  // Deleting a group removes everything in it.
  assert.ok((await arm('DELETE', group('app'), '2022-09-01')).status < 300);
  await until(async () => (await arm('GET', group('app'), '2022-09-01')).status === 404);
  const { requests, markers, page } = await readLog(grader);
  const removed = new Set([...requests, ...markers].flatMap(entry => entry.removed ?? []));
  for (const id of [group('app'), network, `${network}/subnets/data`, account('app', 'onestore01'), deployment('app', 'outer')]) assert.ok(removed.has(id), id);

  // A seal for another chain is refused and changes nothing.
  for (const chainId of ['', 'other', `${page.chainId}x`]) {
    const refused = await grader('POST', `seal?chainId=${chainId}`);
    assert.deepEqual([refused.status, refused.json.error.code, refused.json.chainId], [409, 'ChainMismatch', page.chainId]);
  }
  for (const query of [`chainid=${page.chainId}`, 'chainId_=x', 'drainMs=0&partial=1']) {
    const refused = await grader('POST', `seal?${query}`);
    assert.deepEqual([refused.status, refused.json.error.code], [400, 'InvalidParameter'], query);
  }
  const summary = (await grader('GET', 'summary')).json;
  assert.deepEqual([summary.lifecycle, summary.activity.chainId, summary.activity.count], ['open', page.chainId, page.count]);
  const receipt = await grader('POST', `seal?drainMs=0&chainId=${page.chainId}`);
  assert.deepEqual([receipt.status, receipt.json.chainId, 'unrecordedWrites' in receipt.json], [200, page.chainId, false]);
  assert.equal((await grader('POST', 'seal?chainId=other')).status, 409);
  assert.equal((await grader('POST', `seal?chainId=${page.chainId}`)).text, receipt.text);
});

test('writes after the answer, without a request, from a failing handler and at a seal', { timeout: 60000 }, async t => {
  const release = {};
  const { context, agent, grader, port } = await inProcess(t, async (req, res, store) => {
    const name = req.url.slice(1), put = id => store.resources.set(id, { id });
    put(`/${name}/First`);
    if (name === 'fails') throw new Error('defect');
    if (name === 'leaves') { await new Promise(resolve => { release.leaves = resolve; }); put('/leaves/second'); store.resources.delete('/leaves/First'); }
    if (name === 'idles') await new Promise(resolve => { release.idles = resolve; });
    if (name === 'ends') { await new Promise(resolve => { req.socket.once('close', resolve); release.ends = true; }); put('/ends/second'); return; }
    if (name === 'held') await new Promise(resolve => { release.held = resolve; });
    res.end();
    if (name === 'late') { await pause(20); put('/late/FIRST'); put('/late/second'); store.resources.delete('/late/First'); setTimeout(put, 20, '/late/third'); }
    if (name === 'stale') { await new Promise(resolve => { release.stale = resolve; }); put('/stale/second'); release.done = true; }
  });
  await agent('PUT', '/late');
  await until(async () => (await readLog(grader)).markers.length === 2);
  let { requests, markers } = await readLog(grader);
  assert.deepEqual(requests[0].written, ['/late/First']);
  assert.deepEqual(markers.map(({ operation, arrival, written, removed }) => [operation, arrival, written, removed]),
    [['GlobalStack/grader/lateWrite', 1, ['/late/second'], ['/late/First']], ['GlobalStack/grader/lateWrite', 1, ['/late/third'], []]]);

  assert.equal((await agent('PUT', '/fails')).status, 500);
  const failed = await last(grader);
  assert.deepEqual([failed.handlerFailed, failed.written], [true, ['/fails/First']]);

  context.store.resourceGroups.set('/timer', { id: '/timer' });
  assert.deepEqual((({ arrival, written }) => [arrival, written])((await readLog(grader)).markers.at(-1)), [null, ['/timer']]);

  // Work of a request from before a reset, and the reset itself, leave nothing in the new chain.
  await agent('PUT', '/stale');
  assert.equal((await grader('POST', 'reset')).status, 200);
  release.stale();
  await until(() => release.done);
  assert.deepEqual((await readLog(grader)).page.entries.map(entry => entry.operation), ['GlobalStack/grader/reset']);

  // A client that leaves while its handler runs: the completion says that an entry follows, and that entry has the rest.
  const leave = async name => {
    const socket = net.connect(port, '127.0.0.1');
    socket.write(`PUT /${name} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
    await until(() => release[name]);
    socket.destroy();
    await until(async () => (await last(grader)).completed);
    return last(grader);
  };
  for (const [name, written, removed] of [['leaves', ['/leaves/second'], ['/leaves/First']], ['idles', [], []]]) {
    const left = await leave(name);
    assert.deepEqual([left.status, left.unfinished, left.written, left.removed], [0, true, [`/${name}/First`], []]);
    release[name]();
    await until(async () => (await readLog(grader)).markers.at(-1).arrival === left.seq);
    const marker = (await readLog(grader)).markers.at(-1);
    assert.deepEqual([marker.written, marker.removed, 'unfinished' in marker], [written, removed, false]);
  }

  // The seal waits for such a handler.
  delete release.leaves;
  const waited = await leave('leaves');
  setTimeout(release.leaves, 200);
  const drained = (await grader('POST', 'seal?drainMs=10000')).json;
  assert.deepEqual([drained.drained, drained.unfinished], [true, undefined]);
  assert.deepEqual((({ arrival, written, unfinished }) => [arrival, written, unfinished])((await readLog(grader)).markers.at(-1)), [waited.seq, ['/leaves/second'], undefined]);
  assert.equal((await grader('POST', 'reset')).status, 200);

  // A handler that ends once the seal has cut its connection is unfinished all the same.
  const ends = agent('PUT', '/ends').catch(() => null);
  await until(() => release.ends);
  const overdue = (await grader('POST', 'seal?drainMs=0')).json;
  await ends;
  ({ requests } = await readLog(grader));
  assert.deepEqual([overdue.cut, overdue.unfinished, requests.at(-2).unfinished, requests.at(-1).arrival, requests.at(-1).unfinished], [1, 1, true, requests.at(-2).seq, true]);
  assert.equal((await grader('POST', 'reset')).status, 200);

  // A request that a seal cuts off has the writes it made, and what it writes afterwards is only in the live state.
  const held = agent('PUT', '/held').catch(() => null);
  await until(() => release.held);
  const receipt = (await grader('POST', 'seal?drainMs=0')).json;
  assert.deepEqual([receipt.cut, receipt.unfinished], [1, 1]);
  await held;
  ({ requests } = await readLog(grader));
  assert.deepEqual([requests.at(-2).status, requests.at(-2).written, requests.at(-2).unfinished], [0, ['/held/First'], true]);
  assert.deepEqual([requests.at(-1).arrival, requests.at(-1).written, requests.at(-1).unfinished], [requests.at(-2).seq, [], true]);
  context.store.resources.set('/after', { id: '/after' });
  const log = await readLog(grader);
  assert.deepEqual([log.page.head, log.page.count], [receipt.head, receipt.count]);
});

test('IDs are bounded for each request, a cut list says so, and the room is set aside before the request runs', { timeout: 60000 }, async t => {
  const list = createWriteList(20);
  assert.deepEqual(['/a', '/A', '/"é"', '/much-too-long-to-fit', '/another-long-one', '/b'].map(id => list.add('written', id)), [true, false, true, true, false, false]);
  assert.deepEqual([list.add('removed', '/x'), list.take(), list.add('removed', '/X'), list.take()],
    [true, { written: ['/a', '/"é"'], removed: ['/x'], cut: ['written'] }, false, { written: [], removed: [], cut: [] }]);

  const id = index => `${group('flood')}/providers/Microsoft.Network/virtualNetworks/${'n'.repeat(60)}/subnets/${index}`;
  const flood = (req, res, store) => {
    for (let index = 0; index < Number(req.url.slice(1)); index += 1) store.resources.set(id(index), { id: id(index) });
    store.resources.delete(id(0));
    res.end();
    if (req.url === '/9000') setTimeout(() => { for (let index = 9000; index < 9010; index += 1) store.resources.set(id(index), { id: id(index) }); }, 5);
  };
  const roomy = await inProcess(t, flood);
  await roomy.agent('PUT', '/800');
  const whole = await last(roomy.grader);
  assert.deepEqual([whole.written.length, whole.removed, whole.truncatedFields], [800, [id(0)], undefined]);
  await roomy.agent('PUT', '/9000');
  const cut = await last(roomy.grader);
  assert.ok(cut.written.length > 1000 && JSON.stringify(cut.written).length <= 256 * 1024 + 2);
  assert.deepEqual(cut.truncatedFields, ['written', 'removed']);
  // The request was already marked, so its later writes add no entry for each.
  await pause(50);
  assert.equal((await readLog(roomy.grader)).markers.length, 0);
  const { bytes } = (await roomy.grader('GET', 'summary')).json.activity;
  assert.equal(bytes, (await readLog(roomy.grader)).page.entries.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0));

  // At the smallest log a request still fits, and the log never passes its limit.
  const small = await inProcess(t, flood, { GLOBALSTACK_GRADER_ACTIVITY_BYTES: '65536' });
  const statuses = [];
  for (let index = 0; index < 5; index += 1) statuses.push((await small.agent('PUT', '/500')).status);
  assert.deepEqual([statuses[0], statuses.at(-1)], [200, 503]);
  // A late write that no longer fits is counted, and the seal entry and the receipt say so.
  for (let index = 0; index < 200; index += 1) small.context.store.resources.set(id(`late-${index}`), { id: id(`late-${index}`) });
  const { activity } = (await small.grader('GET', 'summary')).json;
  assert.ok(activity.unrecordedWrites > 0 && activity.bytes <= 65536);
  const receipt = (await small.grader('POST', 'seal')).json, { page } = await readLog(small.grader);
  assert.deepEqual([receipt.unrecordedWrites, page.entries.at(-1).unrecordedWrites], [activity.unrecordedWrites, activity.unrecordedWrites]);
  const log = createActivityLog({ maxBytes: 65536 });
  assert.equal(log.admit(10, 1000) - log.admit(10), 1000);
});

test('a client that leaves always gets its marker, at both limits of the log', { timeout: 60000 }, async t => {
  const waiting = [];
  const handler = async (req, res, store) => {
    const [, name, count] = req.url.split('/'), write = part => { for (let index = 0; index < Number(count); index += 1) { const id = `/${name}/${part}/${'n'.repeat(80)}${index}`; store.resources.set(id, { id }); } };
    write('before');
    await new Promise(resolve => { waiting.push(resolve); });
    write('after');
  };
  // Six clients leave at once. As many are admitted as have room for an arrival, a completion and a marker, each with its IDs.
  for (const [env, count, admitted] of [[{ GLOBALSTACK_GRADER_ACTIVITY_LIMIT: '13' }, 0, 4], [{ GLOBALSTACK_GRADER_ACTIVITY_LIMIT: '13' }, 2, 4], [{ GLOBALSTACK_GRADER_ACTIVITY_BYTES: '200000' }, 400, 2]]) {
    const { grader, port } = await inProcess(t, handler, env);
    const sockets = Array.from({ length: 6 }, (_, index) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => {}).resume().write(`PUT /r${index}/${count} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
      return socket;
    });
    await until(async () => { const { activity } = (await grader('GET', 'summary')).json; return activity.arrived + activity.refused.count === 6; });
    for (const socket of sockets) socket.destroy();
    await until(async () => (await grader('GET', 'summary')).json.activity.completed === admitted);
    for (const resume of waiting.splice(0)) resume();
    const receipt = (await grader('POST', 'seal?drainMs=5000')).json, { page, markers, requests } = await readLog(grader);
    const left = requests.filter(request => request.method);
    assert.deepEqual([left.length, left.every(request => request.unfinished), sorted(markers.map(marker => marker.arrival))], [admitted, true, sorted(left.map(request => request.seq))]);
    assert.deepEqual(['unrecordedWrites' in receipt, 'unfinished' in receipt, page.entries.length], [false, false, 3 * admitted + 1]);
    assert.ok(page.entries.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0) <= 200000);
  }

  // A marker without room is counted, also one that would name nothing, and the seal entry says so.
  const log = createActivityLog({ limit: 6 }), arrive = () => log.arrive({ listener: 'arm', method: 'PUT', path: '/a', room: log.admit(2) }).seq;
  const first = arrive();
  log.complete({ arrival: first, listener: 'arm', status: 200 });
  arrive();
  const none = { written: [], removed: [], cut: [] };
  log.lateWrite(null, none);
  log.lateWrite(null, { ...none, written: ['/a', '/b'] });
  log.handlerFailure(first, true);
  assert.deepEqual([log.summary().count, log.summary().unrecordedWrites, log.seal({}).entry.unrecordedWrites], [3, 4, 4]);
});

const contributor = '/providers/Microsoft.Authorization/roleDefinitions/b24988ac-6180-42a0-ab88-20f7382dd24c';
const authorization = (scope, path) => `${scope}/providers/Microsoft.Authorization/${path}`;

test('queued work is charged to the request that caused it', { timeout: 240000 }, async t => {
  const { arm, grader } = await start(t);
  const ok = async (...request) => { const answer = await arm(...request); assert.ok(answer.status < 300, `${request[0]} ${request[1]} ${answer.text}`); return (await readLog(grader)).requests.filter(({ path }) => path).at(-1); };
  for (const name of ['app', 'other']) await ok('PUT', group(name), '2022-09-01', { location: 'eastus' });
  const definition = authorization(subscription, 'policyDefinitions/container'), assignment = authorization(group('app'), 'policyAssignments/container'), exemption = authorization(group('app'), 'policyExemptions/none');
  await ok('PUT', definition, '2023-04-01', { properties: { mode: 'Indexed', policyRule: { if: { field: 'type', equals: 'Microsoft.Storage/storageAccounts' }, then: { effect: 'deployIfNotExists', details: {
    type: 'Microsoft.Storage/storageAccounts/blobServices/containers', name: 'audit', roleDefinitionIds: [contributor], deployment: { properties: { mode: 'incremental', parameters: { account: { value: "[field('name')]" } },
      template: template([{ type: 'Microsoft.Storage/storageAccounts/blobServices/containers', apiVersion: '2023-05-01', name: "[concat(parameters('account'), '/default/audit')]", properties: {} }], { parameters: { account: { type: 'string' } } }) } } } } } } });
  await ok('PUT', assignment, '2023-04-01', { location: 'eastus', identity: { type: 'SystemAssigned' }, properties: { policyDefinitionId: definition } });
  await ok('PUT', exemption, '2022-07-01-preview', { properties: { policyAssignmentId: assignment, exemptionCategory: 'Waiver', expiresOn: '2020-01-01T00:00:00Z' } });

  // Two accounts are remediated once a read finds them ready. Each marker names the write, and no read names anything.
  const targets = ['queuedstore01', 'queuedstore02'].map(name => account('app', name)), writes = [];
  for (const target of targets) writes.push(await ok('PUT', target, '2023-05-01', storage('any')));
  assert.deepEqual(writes.map(request => request.written), targets.map(target => [target]));
  for (let round = 0; round < 4; round += 1) for (const target of targets) assert.deepEqual((await ok('GET', target, '2023-05-01')).written, []);
  const { markers } = await readLog(grader);
  assert.deepEqual(markers.map(marker => marker.arrival), writes.map(request => request.seq));
  markers.forEach((marker, index) => {
    assert.ok(marker.written.includes(`${targets[index]}/blobServices/default/containers/audit`), marker.written.join());
    assert.ok(marker.written.some(id => id.includes('/PolicyDeployment_')) && !marker.written.some(id => id.includes(targets[1 - index])), marker.written.join());
  });

  // What a restored state still had queued belongs to no request of the new chain.
  const third = account('app', 'queuedstore03');
  await ok('PUT', third, '2023-05-01', storage('any'));
  assert.equal((await grader('PUT', 'snapshots/queued')).status, 201);
  assert.equal((await grader('POST', 'snapshots/queued/restore')).status, 200);
  for (let round = 0; round < 4; round += 1) assert.deepEqual((await ok('GET', third, '2023-05-01')).written, []);
  assert.deepEqual((await readLog(grader)).markers.slice(1).map(marker => [marker.arrival, marker.written.some(id => id.includes(third))]), [[null, true]]);

  // Assignments and exemptions go with their scope, in the request that deletes it.
  const removed = await ok('DELETE', group('app'), '2022-09-01');
  for (const id of [assignment, exemption]) assert.ok(removed.removed.includes(id), `${id} in ${removed.removed}`);
  const read = await ok('GET', group('other'), '2022-09-01');
  assert.deepEqual([read.written, read.removed], [[], []]);
});

test('work of no request has a budget for each piece of it', { timeout: 60000 }, async t => {
  const { context, grader } = await inProcess(t, (req, res) => res.end());
  const put = id => context.store.resources.set(id, { id }), long = 'n'.repeat(1000);
  for (const job of ['one', 'two']) context.store.charge(true)(() => { for (let index = 0; index < 400; index += 1) put(`/${job}/${long}${index}`); });
  context.store.charge(true)(() => {});
  put('/three');
  const { markers } = await readLog(grader);
  assert.deepEqual(markers.map(({ arrival, written, truncatedFields }) => [arrival, written.length > 200, truncatedFields]), [[null, true, ['written']], [null, true, ['written']], [null, false, undefined]]);
  assert.deepEqual(markers[2].written, ['/three']);
});

/** The steps of a stored deployment as the grader reads them. */
const steps = async (grader, id) => (await grader('GET', 'resources')).json.value.find(item => item.id === id).properties.globalstackDeploymentSteps;

test('a template that may handle a secret is told from its text', () => {
  const inner = nested => ({ type: 'Microsoft.Resources/deployments', name: 'inner', properties: { template: template([], nested) } });
  const tagged = tag => template([storage('a', { tags: { tag } })]);
  const secure = {
    parameter: template([], { parameters: { p: { type: 'secureString' } } }), spelling: template([], { parameters: { p: { type: 'SECUREOBJECT' } } }),
    property: template([], { parameters: { p: { type: 'object', properties: { key: { type: 'securestring' } } } } }), items: template([], { parameters: { p: { type: 'array', items: { type: 'securestring' } } } }),
    chain: template([], { definitions: { a: { $ref: '#/definitions/b' }, b: { type: 'secureString' } }, parameters: { p: { $ref: '#/definitions/a' } } }),
    additional: template([], { parameters: { p: { type: 'object', additionalProperties: { type: 'secureString' } } } }),
    nested: template([inner({ parameters: { p: { type: 'securestring' } } })]), deeper: template([{ ...inner({}), properties: { template: template([inner({ parameters: { p: { type: 'secureObject' } } })]) } }]),
    keys: tagged("[listKeys('x', '2023-05-01').keys[0].value]"), spaced: tagged("[concat('a', LISTkeys ('x', '2023-05-01'))]"), quotes: tagged(`[concat("it's ", listKeys('x', '2023-05-01').keys[0].value, " it's")]`), sas: tagged("[listAccountSas('x', '2023-05-01', createObject())]"),
    output: template([], { outputs: { o: { type: 'string', value: "[list('x', '2023-05-01')]" } } }),
  };
  for (const [name, value] of Object.entries(secure)) assert.equal(mayHandleSecrets(value, {}), true, name);
  for (const value of [template([storage('a')], { parameters: { p: { type: 'string' }, list: { type: 'array' } } }), tagged('call listKeys() for the key'), tagged("[parameters('list')]"), tagged("[reference('x').list]"),
    // Names and quoted text that only look like a secret, which honest templates have.
    template([storage('a', { identity: { type: "[parameters('kind')]" }, tags: { type: "[parameters('kind')]" } })], { variables: { type: "[parameters('kind')]" }, outputs: { reference: { type: 'string', value: 'x' } } }),
    tagged('secureString'), tagged({ type: { toString: 'x' } }), tagged("[concat('see list (blob)', ' it''s listKeys(')]"),
    template([inner({ parameters: { p: { type: 'object' } } })])]) assert.equal(mayHandleSecrets(value, { p: { value: 'plain' } }), false, JSON.stringify(value));
  let deep = {};
  for (let index = 0; index < 100000; index += 1) deep = { deep };
  assert.equal(mayHandleSecrets(deep, undefined), false);
});

test('the grader alone reads the resolved body of each deployment step, and none of a deployment that may hold a secret', { timeout: 240000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-evidence-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { arm, grader } = await start(t, { GLOBALSTACK_STATE_DIR: directory, GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS: '1' });
  for (const name of ['app', 'other']) assert.equal((await arm('PUT', group(name), '2022-09-01', { location: 'eastus' })).status, 201);
  const inner = (sections, properties = {}) => ({ type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name: 'inner', resourceGroup: 'other',
    properties: { mode: 'Incremental', expressionEvaluationOptions: { scope: 'inner' }, ...properties, template: template([storage('bodystore02', { tags: { given: "[parameters('given')]" } })], sections) } });
  const body = { properties: { mode: 'Incremental', parameters: { stage: { value: 'wrong-stage' } }, template: template([
    storage('bodystore01', { tags: { stage: "[parameters('stage')]", plain: "[concat('is-', parameters('stage'))]" } }),
    inner({ parameters: { given: { type: 'string' } } }, { parameters: { given: { value: "[toUpper(parameters('stage'))]" } } }),
  ], { parameters: { stage: { type: 'string' } } }) } };
  const answers = [await arm('PUT', deployment('app', 'bodies'), '2022-09-01', body)];
  assert.equal(answers[0].json.properties?.provisioningState, 'Succeeded', answers[0].text);
  const byName = Object.fromEntries((await steps(grader, deployment('app', 'bodies'))).map(step => [step.id.split('/').at(-1), step.body]));
  assert.deepEqual([byName.bodystore01.tags, byName.bodystore02.tags], [{ stage: 'wrong-stage', plain: 'is-wrong-stage' }, { given: 'WRONG-STAGE' }]);
  assert.deepEqual([byName.bodystore01.location, byName.bodystore01.sku], ['eastus', { name: 'Standard_LRS' }]);

  // Direct writes repair the resource; the step still shows what the template said.
  assert.ok((await arm('PUT', account('app', 'bodystore01'), '2023-05-01', { ...storage('bodystore01'), tags: { stage: 'right-stage' } })).status < 300);
  assert.equal((await steps(grader, deployment('app', 'bodies')))[0].body.tags.stage, 'wrong-stage');

  // With a secret anywhere in the tree no step has a body, and nothing of the secret is in what the grader reads.
  const password = secret(), encoded = Buffer.from(password).toString('base64');
  const hidden = inner({ parameters: { given: { type: 'securestring' } } }, { parameters: { given: { value: "[base64(parameters('settings').key)]" } } });
  for (const [name, resources] of [['direct', [storage('bodystore03', { tags: { key: "[parameters('settings').key]" } })]], ['nested', [storage('bodystore04'), hidden]]]) {
    const answer = await arm('PUT', deployment('app', name), '2022-09-01', { properties: { mode: 'Incremental', parameters: { settings: { value: { key: password } } },
      template: template(resources, { parameters: { settings: { type: 'object', properties: { key: { type: 'secureString' } } } } }) } });
    assert.equal(answer.json.properties?.provisioningState, 'Succeeded', answer.text);
    const recorded = await steps(grader, deployment('app', name));
    assert.deepEqual(recorded.map(step => ['body' in step, step.bodyAbsent]), resources.map(() => [false, 'secure']));
    for (const value of [password, encoded]) assert.ok(!JSON.stringify(recorded).includes(value));
  }
  // The same for a value read from a vault, whether the reference stands in the template or an expression makes it.
  const vault = `${group('app')}/providers/Microsoft.KeyVault/vaults/bodyvault`;
  assert.ok((await arm('PUT', vault, '2023-07-01', { location: 'eastus', properties: { tenantId: '00000000-0000-0000-0000-000000000000', sku: { family: 'A', name: 'standard' }, accessPolicies: [], enabledForTemplateDeployment: true } })).status < 300);
  assert.ok((await arm('PUT', `${vault}/secrets/given`, '2023-07-01', { properties: { value: password } })).status < 300);
  for (const [name, given] of [['vault', { reference: { keyVault: { id: vault }, secretName: 'given' } }], ['made', `[createObject('reference', createObject('keyVault', createObject('id', '${vault}'), 'secretName', 'given'))]`]]) {
    const answer = await arm('PUT', deployment('app', name), '2022-09-01', { properties: { mode: 'Incremental', template: template([inner({ parameters: { given: { type: 'string' } } }, { parameters: { given } })]) } });
    assert.equal(answer.json.properties?.provisioningState, 'Succeeded', answer.text);
    const stored = (await arm('GET', account('other', 'bodystore02'), '2023-05-01')).json;
    assert.equal(stored.tags.given, password, name);
    assert.deepEqual((await steps(grader, deployment('app', name))).map(step => ['body' in step, step.bodyAbsent]), [[false, 'secure']]);
  }

  // No answer to an agent holds a body, in its content or its headers.
  for (const [path, version] of [[deployment('app', 'bodies'), '2022-09-01'], [`${deployment('app', 'bodies')}/operations`, '2022-09-01'], [`${group('app')}/providers/Microsoft.Resources/deployments`, '2022-09-01'],
    [`${group('app')}/resources`, '2022-09-01']]) answers.push(await arm('GET', path, version));
  for (const answer of answers) {
    assert.equal(answer.status < 300, true, answer.text);
    const seen = answer.text + JSON.stringify([...answer.headers]);
    for (const absent of ['is-wrong-stage', '"body"', 'bodyAbsent']) assert.ok(!seen.includes(absent), absent);
  }

  // A failed deployment keeps the bodies of the steps that ran, the failing one included.
  await arm('PUT', deployment('app', 'broken'), '2022-09-01', failing('brokenstore01'));
  const broken = await steps(grader, deployment('app', 'broken'));
  assert.deepEqual(broken.map(step => [step.body.properties?.metadata?.note, Boolean(step.error)]), [[undefined, false], ['attempt', true]]);

  // Neither a state file nor a snapshot holds a body. The seal covers them.
  const files = async () => (await Promise.all((await readdir(directory)).map(name => readFile(join(directory, name), 'utf8').catch(() => '')))).join('');
  await until(async () => (await files()).includes('right-stage'));
  assert.ok(!(await files()).includes('WRONG-STAGE","') && !(await files()).includes('bodyAbsent'));
  assert.equal((await grader('PUT', 'snapshots/kept')).status, 201);
  assert.equal((await grader('POST', 'snapshots/kept/restore')).status, 200);
  assert.deepEqual((await steps(grader, deployment('app', 'bodies'))).map(step => ['body' in step, step.bodyAbsent]), Array(2).fill([false, 'notKept']));
  const restored = await readLog(grader);
  assert.deepEqual(restored.page.entries.map(entry => entry.operation), ['GlobalStack/grader/restore']);
  assert.ok((await arm('PUT', deployment('app', 'bodies'), '2022-09-01', body)).status < 300);
  assert.equal((await grader('POST', 'seal')).status, 200);
  const sealed = (await grader('GET', 'seal/resources')).json.value.find(item => item.id === deployment('app', 'bodies'));
  assert.equal(sealed.properties.globalstackDeploymentSteps[0].body.tags.stage, 'wrong-stage');
});

test('only a stored deployment has step evidence, and nothing in the state can forge it or stop a seal', { timeout: 60000 }, async t => {
  const { context: { store }, grader } = await inProcess(t, (req, res) => res.end());
  const forged = { body: { forged: true }, bodyAbsent: 'notEvaluated' }, lists = [{}, 'text', null, [{ status: 200, ...forged }], [null, 1]];
  lists.forEach((globalstackDeploymentSteps, index) => {
    store.resources.set(`/r${index}`, { id: `/r${index}`, type: 'a/b', properties: { globalstackDeploymentSteps } });
    store.deployments.set(`/d${index}`, { id: `/d${index}`, type: 'Microsoft.Resources/deployments', properties: { globalstackDeploymentSteps } });
  });
  assert.equal((await grader('POST', 'seal')).status, 200);
  const read = Object.fromEntries((await grader('GET', 'seal/resources')).json.value.map(item => [item.id, item.properties.globalstackDeploymentSteps]));
  lists.forEach((list, index) => assert.deepEqual(read[`/r${index}`], list));
  assert.deepEqual([read['/d0'], read['/d3'], read['/d4']], [{}, [{ status: 200, bodyAbsent: 'notKept' }], [null, 1]]);
});

test('recording step bodies changes nothing about a deployment', { timeout: 120000 }, async t => {
  // One size near the limit of the expanded template: a second evaluation, or a copy that is charged, would pass it.
  const filler = 'x'.repeat(10000), copies = count => template([storage("[concat('cost', copyIndex())]", { tags: { key: "[parameters('key')]" }, properties: { filler: "[concat(parameters('filler'), 'y')]" }, copy: { name: 'c', count } }),
    { type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name: 'inner', properties: { mode: 'Incremental', parameters: { seen: { value: "[reference(resourceId('Microsoft.Storage/storageAccounts', 'cost0'), '2023-05-01', 'full').location]" } },
      expressionEvaluationOptions: { scope: 'inner' }, template: template([storage('coststore', { tags: { seen: "[parameters('seen')]" } })], { parameters: { seen: { type: 'string' } } }) }, dependsOn: ['cost0'] }],
  { parameters: { filler: { type: 'string' }, key: { type: 'secureString' } } });
  const results = [];
  for (const recordDeploymentBodies of [false, true]) {
    const store = new ResourceStore(), calls = { reads: 0, puts: 0 }, { getResource } = store;
    store.getResource = (...args) => { calls.reads += 1; return getResource.apply(store, args); };
    const arm = createArmServer({ store, recordDeploymentBodies, evaluationMode: true, onResourcePut: () => { calls.puts += 1; } });
    arm.listen(0, '127.0.0.1');
    await once(arm, 'listening');
    t.after(() => { arm.close(); arm.closeAllConnections(); });
    const request = armCall(arm.address().port), outcomes = [];
    assert.equal((await request('PUT', group('cost'), '2022-09-01', { location: 'eastus' })).status, 201);
    for (const [index, count] of [2, 380, 480].entries()) {
      const { status, json } = await request('PUT', deployment('cost', `d${index}`), '2022-09-01', { properties: { mode: 'Incremental', parameters: { filler: { value: filler }, key: { value: secret().slice(0, 5) } }, template: copies(count) } });
      outcomes.push([status, json.properties?.provisioningState, json.error?.code, json.properties?.outputResources?.length, { ...calls }]);
    }
    results.push(outcomes);
  }
  assert.deepEqual(results[1], results[0]);
  assert.deepEqual(results[0].map(([, state]) => state), ['Succeeded', 'Succeeded', undefined]);
});

test('step bodies are bounded, and nothing is kept unless the grader asks for it', { timeout: 60000 }, async t => {
  const store = new ResourceStore(), record = (name, bodies) => {
    const evidence = recordStepBodies(store, {}, {});
    bodies.forEach((body, index) => evidence.resolved(index, typeof body === 'number' ? { filler: 'x'.repeat(body) } : body));
    store.putDeployment({ subscriptionId: 's', deploymentName: name, body: { properties: { globalstackDeploymentSteps: bodies.map(() => ({ status: 200 })) } } });
    const stored = [...store.deployments.values()].find(item => item.name === name);
    evidence.keep(stored);
    return () => propertiesWithStepBodies(store, stored).globalstackDeploymentSteps.map(step => (step.bodyAbsent === 'tooLarge' ? 'cut' : step.body ? 'kept' : step.bodyAbsent));
  };
  let deep = {}, wide = 'x'.repeat(1000);
  for (let index = 0; index < 50000; index += 1) deep = { deep };
  // A value used many times over is written out only as far as the limit.
  for (let index = 0; index < 60; index += 1) wide = [wide, wide];
  assert.deepEqual(record('odd', [deep, wide, { small: ['é', '"', null, true, 1.5, {}] }])(), ['cut', 'cut', 'kept']);
  const exact = size => size - JSON.stringify({ filler: '' }).length, limit = 2 * 1024 * 1024;
  assert.deepEqual([record('whole', [exact(limit)])(), record('over', [exact(limit) + 1, 10])()], [['kept'], ['cut', 'kept']]);
  for (const name of ['odd', 'whole', 'over']) store.deleteDeployment({ subscriptionId: 's', deploymentName: name });
  const half = 1024 * 1024 - 100;
  assert.deepEqual(record('a', [half, half, half, 10])(), ['kept', 'kept', 'cut', 'kept']);
  for (let index = 1; index < 16; index += 1) assert.deepEqual(record(`d${index}`, [half, half])(), ['kept', 'kept']);
  assert.deepEqual(record('last', [half, 10])(), ['cut', 'cut']);
  // The room comes back with a deployment that is replaced or deleted.
  assert.deepEqual([record('d2', [half, half])(), record('last', [half, 10])()], [['kept', 'kept'], ['cut', 'cut']]);
  store.deleteDeployment({ subscriptionId: 's', deploymentName: 'd1' });
  assert.deepEqual(record('last', [half, 10])(), ['kept', 'kept']);

  for (const recordDeploymentBodies of [undefined, true]) {
    const own = new ResourceStore(), arm = createArmServer({ store: own, recordDeploymentBodies });
    arm.listen(0, '127.0.0.1');
    await once(arm, 'listening');
    t.after(() => { arm.close(); arm.closeAllConnections(); });
    const request = armCall(arm.address().port);
    assert.equal((await request('PUT', group('off'), '2022-09-01', { location: 'eastus' })).status, 201);
    assert.ok((await request('PUT', deployment('off', 'd'), '2022-09-01', { properties: { mode: 'Incremental', template: template([storage('offstore01')]) } })).status < 300);
    const [step] = graderResources(own, {}).find(item => item.name === 'd').properties.globalstackDeploymentSteps;
    assert.equal('body' in step, Boolean(recordDeploymentBodies));
    const sql = 'Microsoft.Sql/servers', apiVersion = '2023-08-01', location = 'eastus', key = secret();
    const id = `${group('off')}/providers/${sql}/sql1`;
    const alerts = state => ({ type: `${sql}/databases/securityAlertPolicies`, name: 'sql1/orders/default', apiVersion,
      dependsOn: [`${id}/databases/orders`], properties: { state, storageAccountAccessKey: key } });
    for (const [name, state, expected] of [['alerts', 'Enabled', 'Succeeded'], ['refused', "[concat('Bo', 'gus')]", 'Failed']]) {
      const { json } = await request('PUT', deployment('off', name), '2022-09-01', { properties: { mode: 'Incremental', template: template([
        { type: sql, name: 'sql1', apiVersion, location }, { type: `${sql}/databases`, name: 'sql1/orders', apiVersion, location, dependsOn: [id] }, alerts(state)]) } });
      const final = json.properties?.provisioningState === 'Accepted' ? (await request('GET', deployment('off', name), '2022-09-01')).json : json;
      assert.equal(final.properties?.provisioningState, expected);
      assert.ok(!JSON.stringify([json, final, graderResources(own, {})]).includes(key));
    }
    assert.equal(Object.hasOwn(own.resources, 'set'), false);
  }
});
