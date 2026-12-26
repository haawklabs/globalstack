import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { activityPageBytes, createActivityLog, principalOf, verifyActivityPage } from '../../../apps/emulator/grader.mjs';

const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));
const token = 'page-bytes-'.padEnd(40, 'x');
const groups = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups';
const sha256 = text => createHash('sha256').update(text).digest('hex');

// Not fetch(): it would write a quote in the target as %22.
function call(port, method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port, method, path, headers }, async res => {
      const chunks = [];
      try { for await (const chunk of res) chunks.push(chunk); } catch (error) { return reject(error); }
      resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
    }).on('error', reject).end(body);
  });
}

async function readLog(read, label) {
  const entries = [], sizes = [];
  let previousHash = null, page;
  do {
    const answer = await read(page?.nextAfter ?? 0);
    assert.equal(answer.status, 200, label);
    page = JSON.parse(answer.body);
    assert.ok(verifyActivityPage(page), label);
    assert.equal(page.previousHash, previousHash ?? page.genesis);
    previousHash = page.entries.at(-1).hash;
    entries.push(...page.entries);
    sizes.push(answer.body.length);
  } while (page.nextAfter !== null);
  assert.equal(entries.length, page.count);
  return { entries, sizes };
}

test('long targets and a large resource cannot make a page of the log larger than its limit, and every page is read', { timeout: 240000 }, async t => {
  const randomPorts = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
  const child = fork(server, [], { silent: true, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...randomPorts, GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token } });
  child.stdout.resume();
  child.stderr.resume();
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  const [{ ports }] = await once(child, 'message');
  const grader = (method, path, headers) => call(ports.grader, method, path, { headers: { authorization: `Bearer ${token}`, ...headers } });

  const target = `${groups}/${'"'.repeat(15000)}`;
  for (let index = 0; index < 700; index += 1) assert.equal((await call(ports.arm, 'GET', target)).status, 401);
  const fill = '"'.repeat(3_900_000);
  const put = async (path, version, body) => (await call(ports.arm, 'PUT', `${groups}/large${path}?api-version=${version}`, { headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
  assert.equal(await put('', '2022-09-01', { location: 'eastus' }), 201);
  assert.ok(await put('/providers/Microsoft.Storage/storageAccounts/largeaccount', '2023-05-01', { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: { fill } }) < 300);
  const receipt = JSON.parse((await grader('POST', '/grader/v1/seal')).body);

  for (const route of ['/grader/v1/activity', '/grader/v1/seal/activity']) {
    const { entries, sizes } = await readLog(after => grader('GET', `${route}?limit=10000&after=${after}`), route);
    assert.equal(entries.length, 1405);
    assert.ok(sizes.length > 1 && sizes.every(size => size < activityPageBytes + 1024), `${route} ${sizes}`);
    const { resourceId, operation, truncatedFields } = entries.find(entry => entry.phase === 'completion');
    assert.deepEqual([resourceId, truncatedFields], [`${groups}/${'"'.repeat(15000)}`.slice(0, 2048), ['resourceId']]);
    assert.equal(operation, 'Microsoft.Resources/subscriptions/resourceGroups/read');
    // A reader can ask for less, always gets an entry, and cannot ask for more.
    const small = await readLog(after => grader('GET', `${route}?maxBytes=100000&after=${after}`), route);
    assert.deepEqual(small.entries, entries);
    assert.ok(small.sizes.every(size => size < 100000 + 1024));
    assert.equal(JSON.parse((await grader('GET', `${route}?maxBytes=1`)).body).entries.length, 1);
    for (const bad of ['0', '1.5', 'x', String(activityPageBytes + 1)]) assert.equal((await grader('GET', `${route}?maxBytes=${bad}`)).status, 400, bad);
  }

  // The resource is alone on its page, and the page can be read in ranges.
  const route = '/grader/v1/seal/resources?type=Microsoft.Storage/storageAccounts&maxBytes=1000', whole = (await grader('GET', route)).body;
  const ranged = (from, to, path = route) => grader('GET', path, { range: `bytes=${from}-${to}` });
  const piece = 3_000_000, parts = [];
  for (let from = 0; from < whole.length; from += piece) {
    const part = await ranged(from, from + piece - 1), end = Math.min(from + piece, whole.length);
    assert.deepEqual([part.status, part.headers['content-range'], part.headers.etag], [206, `bytes ${from}-${end - 1}/${whole.length}`, `"${sha256(whole)}"`]);
    parts.push(part.body);
    // Another page read in between does not mix with this one.
    assert.deepEqual(JSON.parse((await ranged(0, 9999, '/grader/v1/seal/resources?type=none')).body), { count: 0, value: [], nextAfter: null });
  }
  assert.ok(parts.length > 2 && Buffer.concat(parts).equals(whole));
  assert.deepEqual([(await ranged(whole.length, whole.length)).status, (await ranged(whole.length - 1, 1e12)).body.toString()], [416, '}']);
  for (const [validator, status, body] of [[`"${sha256(whole)}"`, 206, '{'], [`"${'0'.repeat(64)}"`, 200, whole], [`W/"${sha256(whole)}"`, 200, whole], [new Date().toUTCString(), 200, whole]]) {
    const answer = await grader('GET', route, { range: 'bytes=0-0', 'if-range': validator });
    assert.deepEqual([answer.status, answer.headers.etag], [status, `"${sha256(whole)}"`], validator);
    assert.ok(answer.body.equals(Buffer.from(body)), validator);
  }
  const page = JSON.parse(whole);
  assert.equal(page.value[0].properties.fill, fill);
  assert.equal(sha256(JSON.stringify(JSON.parse((await grader('GET', '/grader/v1/seal/resources')).body).value)), receipt.stateHash);
});

test('every value a request brings into the log is cut at its limit and marked, and one entry stays under 40 KiB', () => {
  const log = createActivityLog(), wide = '\u0001';
  const bearer = oid => principalOf({ headers: { authorization: `Bearer e30.${Buffer.from(JSON.stringify({ oid })).toString('base64url')}.x` }, url: '/' });
  assert.deepEqual(bearer('a'.repeat(128)), { kind: 'bearer', objectId: 'a'.repeat(128) });
  assert.deepEqual(bearer('a'.repeat(129)), { kind: 'bearer', objectId: 'a'.repeat(128), truncated: true });

  const rules = Array.from({ length: 100 }, (_, index) => ({ rule: `${index}-`.padEnd(64, 'r'), effect: 'slowProvisioning' }));
  const first = log.arrive({ listener: 'arm', method: 'PUT', path: wide.repeat(2048), truncated: true, principal: bearer(wide.repeat(500)) });
  const whole = log.complete({ arrival: first.seq, listener: 'arm', status: 200, operation: 'o'.repeat(2048), resourceId: 'i'.repeat(2048), faults: rules });
  assert.deepEqual([whole.operation.length, whole.resourceId.length, whole.faults, 'truncatedFields' in whole], [2048, 2048, rules, false]);

  const second = log.arrive({ listener: 'arm', method: 'PUT', path: '/' });
  // The rule that acted last is behind more repeats than the list holds.
  const repeated = [...Array(500).fill(rules[0]), ...rules.slice(1)];
  const cut = log.complete({ arrival: second.seq, listener: 'arm', status: 200, operation: wide.repeat(2049), resourceId: wide.repeat(90000), faults: repeated });
  assert.deepEqual([cut.operation, cut.resourceId, cut.faults], [wide.repeat(2048), wide.repeat(2048), rules]);
  assert.deepEqual(cut.truncatedFields, ['operation', 'resourceId', 'faults']);
  for (const entry of [first, whole, cut]) assert.ok(Buffer.byteLength(JSON.stringify(entry)) < 40 * 1024);
  assert.ok(verifyActivityPage(log.page()));
});
