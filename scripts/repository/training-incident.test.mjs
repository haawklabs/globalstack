import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../apps/emulator/endpoints.mjs';

async function worker(t) {
  const token = randomBytes(32).toString('hex');
  const ports = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
  const server = fileURLToPath(new URL('../../apps/emulator/server.mjs', import.meta.url));
  const child = fork(server, [], { silent: true, env: {
    PATH: process.env.PATH, ...ports, GLOBALSTACK_HOST: '127.0.0.1', GLOBALSTACK_OUTBOUND: 'deny',
    GLOBALSTACK_AZURE_PROXY: 'strict', GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token,
  } });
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

test('storage deployment recovers from a seeded throttle and clears faults on failure', { timeout: 30000 }, async t => {
  const client = await worker(t);
  assert.ok((await client.arm('PUT', path, { location: 'eastus' })).ok);
  const type = 'Microsoft.Storage/storageAccounts';
  const plan = { seed: 7, rules: [{
    id: 'first-write', match: { listener: 'arm', method: 'PUT', resourceType: type },
    effect: { type: 'throttle', retryAfterSeconds: 1 }, times: 1,
  }] };
  const write = name => client.arm('PUT', `${group}/providers/${type}/${name}?api-version=2023-05-01`,
    { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} });
  async function duringFault(run) {
    try {
      assert.ok((await client.grade('PUT', 'faults', plan)).ok);
      await run();
    } finally {
      assert.ok((await client.grade('DELETE', 'faults')).ok);
    }
  }
  await duringFault(async () => {
    const first = await write('gstraining01');
    assert.equal(first.status, 429);
    assert.equal(first.headers.get('retry-after'), '1');
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.ok((await write('gstraining01')).ok);
  });
  await assert.rejects(duringFault(async () => { throw new Error('stopped'); }), /stopped/);
  assert.ok((await write('gstraining02')).ok);
});
