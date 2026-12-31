import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { largerThan, resourcePage } from '../../../apps/emulator/grader.mjs';

const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));
const token = 'resource-pages-'.padEnd(40, 'x');
const subscription = '/subscriptions/00000000-0000-0000-0000-000000000000';

test('the resource list can be read in pages by count and by size, and the pages are the list', { timeout: 120000 }, async t => {
  const randomPorts = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
  const child = fork(server, [], { silent: true, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...randomPorts, GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token } });
  child.stdout.resume();
  child.stderr.resume();
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  const [ready] = await once(child, 'message');
  // Group names in mixed case: the list is sorted, and `after` compared, without case.
  const names = ['Alpha', 'bravo', 'Charlie', 'delta', 'Echo'];
  for (const name of names) {
    const made = await fetch(`http://127.0.0.1:${ready.ports.arm}${subscription}/resourceGroups/${name}?api-version=2022-09-01`, { method: 'PUT',
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body: JSON.stringify({ location: 'eastus', tags: { ...Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`fill${index}`, 'x'.repeat(245)])), length: '-9' } }) });
    assert.ok(made.ok);
  }
  const read = async query => {
    const response = await fetch(`http://127.0.0.1:${ready.ports.grader}/grader/v1/resources${query}`, { headers: { authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json() };
  };
  const whole = (await read('')).body;
  assert.equal(whole.count, 5);
  assert.equal(whole.nextAfter, null);
  assert.deepEqual(whole.value.map(item => item.name), names);

  const pages = async query => {
    const value = [], sizes = [];
    for (let after = null; ;) {
      const { body } = await read(`?${query}${after === null ? '' : `&after=${encodeURIComponent(after)}`}`);
      assert.equal(body.count, 5);
      value.push(...body.value);
      sizes.push(body.value.length);
      if (body.nextAfter === null) return { value, sizes };
      after = body.nextAfter;
    }
  };
  // `refuseAbove` counts one for each value and each character of a string or a property name, and nothing twice.
  const held = value => 1 + (typeof value === 'string' ? value.length : value === null || typeof value !== 'object' ? 0
    : Array.isArray(value) ? value.reduce((sum, item) => sum + held(item), 0) : Object.entries(value).reduce((sum, [key, item]) => sum + key.length + held(item), 0));
  const size = items => items.reduce((sum, { provisioningState: _, ...item }) => sum + Object.values(item).reduce((each, value) => each + held(value), 0), 0);
  const total = size(whole.value);
  assert.deepEqual(await read(`?refuseAbove=${total}`), { status: 200, body: whole });
  const { status, body } = await read(`?refuseAbove=${total - 1}`);
  assert.deepEqual([status, body.error.code, typeof body.chainId, 'value' in body], [413, 'StateTooLarge', 'string', false]);
  for (const bad of ['0', '-1', 'x', '']) assert.equal((await read(`?refuseAbove=${bad}`)).status, 400, bad);

  assert.deepEqual(await pages('limit=2'), { value: whole.value, sizes: [2, 2, 1] });
  // Each group is a little over 2,000 bytes: two fit in 5,000, and one alone is returned even when it does not fit.
  assert.deepEqual(await pages('maxBytes=5000'), { value: whole.value, sizes: [2, 2, 1] });
  assert.deepEqual(await pages('maxBytes=10'), { value: whole.value, sizes: [1, 1, 1, 1, 1] });
  assert.deepEqual(await pages('limit=1&maxBytes=100000'), { value: whole.value, sizes: [1, 1, 1, 1, 1] });

  // The value to send back is short and plain whatever the ID is, and names one resource of the list.
  const first = (await read('?limit=2')).body;
  assert.match(first.nextAfter, /^[0-9a-f]{64}$/);
  assert.deepEqual((await read(`?after=${first.nextAfter}`)).body.value.map(item => item.name), names.slice(2));
  const last = (await read(`?limit=4&after=${first.nextAfter}`)).body;
  assert.deepEqual([last.value.length, last.nextAfter], [3, null]);
  // A value that names no resource of the list, such as one whose resource has been deleted, is refused: the list changed.
  for (const stale of ['0'.repeat(64), encodeURIComponent(whole.value[1].id), '']) {
    const answer = await read(`?after=${stale}`);
    assert.deepEqual([answer.status, answer.body.error.code], [409, 'ListChanged'], stale);
  }
  const gone = await fetch(`http://127.0.0.1:${ready.ports.arm}${subscription}/resourceGroups/bravo?api-version=2022-09-01`, { method: 'DELETE', headers: { authorization: 'Bearer globalstack-local-token' } });
  assert.ok(gone.status < 300);
  for (let attempt = 0; (await read('')).body.count === 5; attempt += 1) { assert.ok(attempt < 100); await new Promise(resolve => setTimeout(resolve, 50)); }
  assert.equal((await read(`?after=${first.nextAfter}`)).status, 409);
  assert.deepEqual((await read('?type=Microsoft.Resources/resourceGroups&limit=4')).body.value.length, 4);
  // An identity and zones are listed for the resources that have them, and counted.
  for (const [path, extra] of [['Network/publicIPAddresses/ip?api-version=2023-09-01', { zones: ['1'], sku: { name: 'Standard' }, properties: { publicIPAllocationMethod: 'Static' } }],
    ['Storage/storageAccounts/pagesidentity01?api-version=2023-05-01', { kind: 'StorageV2', sku: { name: 'Standard_LRS' }, identity: { type: 'SystemAssigned' } }]]) {
    const send = init => fetch(`http://127.0.0.1:${ready.ports.arm}${subscription}/resourceGroups/Alpha/providers/Microsoft.${path}`,
      { headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, ...init });
    const made = await send({ method: 'PUT', body: JSON.stringify({ location: 'eastus', ...extra }) });
    assert.ok(made.ok, await made.text());
    // The reads take it through its provisioning states, which have names of different lengths.
    for (let count = 0; count < 4; count += 1) await (await send()).text();
  }
  const more = (await read('')).body;
  assert.deepEqual(more.value.filter(item => item.zones || item.identity).map(item => [item.name, item.zones, item.identity?.type]),
    [['ip', ['1'], undefined], ['pagesidentity01', undefined, 'SystemAssigned']]);
  assert.equal((await read(`?refuseAbove=${size(more.value)}`)).status, 200);
  assert.equal((await read(`?refuseAbove=${size(more.value) - 1}`)).status, 413);
  for (const bad of ['limit=0', 'limit=-1', 'limit=1.5', 'limit=abc', 'maxBytes=0', 'maxBytes=', 'limit=1e3']) {
    const answer = await read(`?${bad}`);
    assert.deepEqual([answer.status, answer.body.error.code], [400, 'InvalidPage'], bad);
  }
});

test('IDs that differ only in an unpaired surrogate, or are very long, each have their own place in the list', () => {
  const all = ['/a/\ud800', '/a/\ud801', '/a/\ufffd', `/a/${'('.repeat(100000)}`, '/b'].map(id => ({ id }));
  const read = [];
  for (let after = null, pages = 0; ; pages += 1) {
    assert.ok(pages < 10);
    const page = resourcePage(all, new URLSearchParams(after === null ? { limit: '1' } : { limit: '1', after }));
    read.push(...page.value);
    if (page.nextAfter === null) break;
    assert.match(page.nextAfter, /^[0-9a-f]{64}$/);
    after = page.nextAfter;
  }
  assert.deepEqual(read, all);
});

test('the count of stored values stops at its limit and counts nothing twice', () => {
  const storeOf = (...items) => ({ resourceGroups: new Map(items.map((item, index) => [index, item])), resources: new Map(), deployments: new Map(), linked: () => record => record });
  // Eight fields, one each.
  const counts = (properties, total) => assert.deepEqual([largerThan(storeOf({ properties }), 7 + total), largerThan(storeOf({ properties }), 6 + total)], [false, true]);
  counts(null, 1);
  counts('four', 5);
  counts([], 1);
  counts([null, 1, 'ab', [true]], 8);
  counts({ ab: null, c: { d: 'e' } }, 1 + 3 + 2 + 3);
  counts(Array(525000).fill(null), 525001);
  counts(Object.create({ inherited: 1 }), 1);

  let read = 0;
  const watched = Object.defineProperties({}, Object.fromEntries(Array.from({ length: 100000 }, (_, index) => [`k${index}`, { enumerable: true, get() { read += 1; return {}; } }])));
  assert.equal(largerThan(storeOf({ properties: watched }), 18), true);
  assert.ok(read > 0 && read <= 10, String(read));
  const list = new Proxy(Array(100000).fill(null), { get(target, name, receiver) { if (/^\d/.test(String(name))) read += 1; return Reflect.get(target, name, receiver); } });
  read = 0;
  assert.equal(largerThan(storeOf({ properties: list }), 18), true);
  assert.equal(read, 0);
  // Resources after the one that passed the limit are not looked at.
  assert.equal(largerThan(storeOf({ properties: 'x'.repeat(20) }, { get properties() { throw new Error('read'); } }), 18), true);
});
