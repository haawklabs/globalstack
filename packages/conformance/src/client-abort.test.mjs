import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';
import { answered } from './support/activity.mjs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { fixedPorts } from './support/fixed-ports.mjs';

const run = promisify(execFile);
const fixture = fileURLToPath(new URL('./support/request-guard-fixture.mjs', import.meta.url));
const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));
const token = 'client-abort-'.padEnd(40, 'x');

// Each mode is a handler in the fixture; the client always leaves in the middle of its request body.
const outcome = mode => run(process.execPath, [fixture, mode]).then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), error => ({ code: error.code, stderr: error.stderr }));

test('a client that leaves in the middle of its body does not end the process', async () => {
  for (const mode of ['abort', 'events', 'queued']) assert.deepEqual(await outcome(mode), { code: 0, stdout: 'alive\n', stderr: '' }, mode);
});

test('every other failure of a handler is reported and does not end the process', async () => {
  for (const [mode, message] of [['defect', 'Cannot read properties of null'], ['thrown', 'sync defect'],
    // The same code and message on another error object, as a backend reset has: not the client's doing.
    ['lookalike', '"message":"aborted"'],
    // The handler or the emulator ended the exchange itself.
    ['selfDestroyed', 'Premature close'], ['endedHere', '"message":"aborted"']]) {
    const result = await outcome(mode);
    assert.deepEqual([result.code, result.stdout], [0, 'alive\n'], `${mode}: ${JSON.stringify(result)}`);
    assert.match(result.stderr, /^\[globalstack\] handler failed \{/m, mode);
    assert.ok(result.stderr.includes(message), `${mode}: ${result.stderr.slice(0, 300)}`);
  }
});

test('the emulator survives bodies cut short and a reset during an upload, and records them without a status', { timeout: 120000 }, async t => {
  const randomPorts = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
  const child = fork(server, [], { silent: true, env: await fixedPorts({ PATH: process.env.PATH, HOME: process.env.HOME, ...randomPorts, GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token }) });
  let stderr = '';
  child.stdout.resume();
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  const [ready] = await once(child, 'message');
  assert.equal(ready.type, 'ready');
  const grader = async (method, path) => (await fetch(`http://127.0.0.1:${ready.ports.grader}${path}`, { method, headers: { authorization: `Bearer ${token}` } })).json();
  // Fifty bytes promised, one sent. `cut` closes the connection; without it the upload stays open.
  const upload = async (port, path, host, cut = true) => {
    const socket = net.connect(port, '127.0.0.1');
    t.after(() => socket.destroy());
    socket.on('error', () => {});
    await once(socket, 'connect');
    socket.write(`${path.includes('/create') ? 'POST' : 'PUT'} ${path} HTTP/1.1\r\nHost: ${host}\r\nAuthorization: Bearer globalstack-local-token\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{`);
    await new Promise(resolve => setTimeout(resolve, 150));
    if (cut) { socket.destroy(); await new Promise(resolve => setTimeout(resolve, 150)); }
  };
  // The vault has to exist, or the request is answered before its body is read.
  const subscription = '/subscriptions/00000000-0000-0000-0000-000000000000';
  const arm = (path, body) => fetch(`http://127.0.0.1:${ready.ports.arm}${subscription}${path}`, { method: 'PUT',
    headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.ok((await arm('/resourceGroups/abort?api-version=2022-09-01', { location: 'eastus' })).ok);
  assert.ok((await arm('/resourceGroups/abort/providers/Microsoft.KeyVault/vaults/abortvault01?api-version=2023-07-01', { location: 'eastus',
    properties: { tenantId: '00000000-0000-0000-0000-000000000000', sku: { family: 'A', name: 'standard' }, accessPolicies: [] } })).ok);
  const uploads = [
    [ready.ports.keyVault, '/secrets/cut?api-version=7.4', 'abortvault01.vault.azure.net'],
    [ready.ports.keyVault, '/keys/cut/create?api-version=7.4', 'abortvault01.vault.azure.net'],
    [ready.ports.arm, '/secrets/cut?api-version=7.4', 'abortvault01.vault.localhost'],
  ];
  for (const [port, path, host] of uploads) {
    await upload(port, path, host);
    assert.equal(child.exitCode, null, `${path} on ${host}: ${stderr}`);
  }
  const cutEntries = answered((await grader('GET', '/grader/v1/activity')).entries).filter(entry => entry.path?.includes('/cut'));
  assert.deepEqual(cutEntries.map(entry => entry.status), [0, 0, 0]);

  for (const [port, path, host] of uploads) await upload(port, path, host, false);
  assert.equal((await grader('POST', '/grader/v1/reset')).complete, true);
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(child.exitCode, null, `after a reset during uploads: ${stderr}`);
  assert.equal((await grader('GET', '/grader/v1/summary')).activity.inFlight, 0);
});
