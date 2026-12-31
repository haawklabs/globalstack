import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../apps/emulator/endpoints.mjs';
import { fixedPorts } from '../../packages/conformance/src/support/fixed-ports.mjs';

async function worker(t) {
  const token = randomBytes(32).toString('hex');
  const ports = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
  const server = fileURLToPath(new URL('../../apps/emulator/server.mjs', import.meta.url));
  const child = fork(server, [], { silent: true, env: await fixedPorts({
    PATH: process.env.PATH, ...ports, GLOBALSTACK_HOST: '127.0.0.1', GLOBALSTACK_OUTBOUND: 'deny',
    GLOBALSTACK_AZURE_PROXY: 'strict', GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token,
  }) });
  child.stdout.resume();
  child.stderr.resume();
  const exit = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await exit;
  });
  const [ready] = await Promise.race([once(child, 'message'), exit]);
  assert.equal(ready?.type, 'ready');
  const request = (port, bearer, method, path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method, redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return {
    token,
    arm: (method, path, body) => request(ready.ports.arm, 'globalstack-local-token', method, path, body),
    grade: (method, path, body, credential = token) => request(ready.ports.grader, credential, method, '/grader/v1/' + path, body),
  };
}

const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/training';
const path = group + '?api-version=2022-09-01';

test('a reset and a grader token are scoped to one concurrent training worker', { timeout: 30000 }, async t => {
  const [left, right] = await Promise.all([worker(t), worker(t)]);
  const locations = ['eastus', 'westeurope'];
  async function read(client) {
    const response = await client.arm('GET', path);
    assert.equal(response.status, 200);
    return (await response.json()).location;
  }
  await Promise.all([left, right].map(async (client, index) => {
    assert.ok((await client.arm('PUT', path, { location: locations[index] })).ok);
  }));
  assert.deepEqual(await Promise.all([read(left), read(right)]), locations);
  assert.equal((await right.grade('GET', 'summary', undefined, left.token)).status, 401);
  assert.equal((await left.grade('GET', 'summary', undefined, right.token)).status, 401);
  const reset = await left.grade('POST', 'reset');
  assert.equal(reset.status, 200);
  assert.equal((await reset.json()).complete, true);
  assert.equal((await left.arm('GET', path)).status, 404);
  assert.equal(await read(right), locations[1]);
});
