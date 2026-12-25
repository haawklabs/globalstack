import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';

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
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body: JSON.stringify({ location: 'eastus', tags: { fill: 'x'.repeat(2000) } }) });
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
  assert.deepEqual(await pages('limit=2'), { value: whole.value, sizes: [2, 2, 1] });
  // Each group is a little over 2,000 bytes: two fit in 5,000, and one alone is returned even when it does not fit.
  assert.deepEqual(await pages('maxBytes=5000'), { value: whole.value, sizes: [2, 2, 1] });
  assert.deepEqual(await pages('maxBytes=10'), { value: whole.value, sizes: [1, 1, 1, 1, 1] });
  assert.deepEqual(await pages('limit=1&maxBytes=100000'), { value: whole.value, sizes: [1, 1, 1, 1, 1] });

  const afterUpper = (await read(`?after=${encodeURIComponent(whole.value[1].id.toUpperCase())}`)).body;
  assert.deepEqual(afterUpper.value.map(item => item.name), names.slice(2));
  assert.deepEqual((await read(`?after=${encodeURIComponent(whole.value[4].id)}`)).body, { count: 5, value: [], nextAfter: null });
  assert.deepEqual((await read('?type=Microsoft.Resources/resourceGroups&limit=4')).body.value.length, 4);
  for (const bad of ['limit=0', 'limit=-1', 'limit=1.5', 'limit=abc', 'maxBytes=0', 'maxBytes=', 'limit=1e3']) {
    const answer = await read(`?${bad}`);
    assert.deepEqual([answer.status, answer.body.error.code], [400, 'InvalidPage'], bad);
  }
});
