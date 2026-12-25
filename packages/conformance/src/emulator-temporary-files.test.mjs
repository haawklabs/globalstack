import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';

const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));

test('a stopped emulator leaves no files in the temporary directory', async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'gs-temporary-files-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const randomPorts = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, '0']));
  const child = fork(server, [], { silent: true, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...randomPorts, TMPDIR: temporary, TEMP: temporary, TMP: temporary } });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  const [ready] = await once(child, 'message');
  assert.equal(ready.type, 'ready', stderr);

  // The local IoT Hub certificate is generated with openssl; where that is missing the endpoint is off and nothing is written.
  if (ready.ports.iotHubMqtt) assert.equal((await readdir(temporary)).filter(name => name.startsWith('globalstack-iothub-')).length, 1);
  child.kill('SIGTERM');
  await exited;
  assert.deepEqual(await readdir(temporary), []);
});

test('a second stop signal joins the first stop: one clean exit and nothing left behind', async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'gs-temporary-files-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const randomPorts = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, '0']));
  const child = fork(server, [], { silent: true, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...randomPorts, TMPDIR: temporary, TEMP: temporary, TMP: temporary } });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  const [ready] = await once(child, 'message');
  assert.equal(ready.type, 'ready', stderr);

  child.kill('SIGTERM');
  child.kill('SIGINT');
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null], stderr);
  assert.deepEqual(await readdir(temporary), []);
});
