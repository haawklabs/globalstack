import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';

const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));

// Sent as written: an HTTP client would refuse to build these targets.
function statusOf(port, target, host) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let received = '';
    socket.setTimeout(10000, () => socket.destroy(new Error(`no answer for ${target}`)));
    socket.on('data', chunk => { received += chunk; });
    socket.on('error', reject);
    socket.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(received)?.[1] ?? 0)));
    socket.on('connect', () => socket.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
  });
}

test('a request target that is not a path is answered 400 on every plain HTTP listener and stops nothing', { timeout: 120000 }, async t => {
  const randomPorts = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
  const child = fork(server, [], { silent: true, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...randomPorts } });
  child.stdout.resume();
  child.stderr.resume();
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  const [ready] = await once(child, 'message');
  assert.equal(ready.type, 'ready');

  const listeners = Object.entries(ready.ports).filter(([, port]) => typeof port === 'number');
  assert.ok(listeners.length >= 15, `only ${listeners.length} listeners`);
  for (const [name, port] of listeners) {
    // The management port also answers for vault and storage hosts.
    for (const host of name === 'arm' ? ['localhost', 'v1.vault.localhost', 'acct.blob.localhost'] : ['localhost']) {
      for (const target of ['//[', 'http://[', '/\\\\[', '//[::1']) {
        assert.equal(await statusOf(port, target, host), 400, `${name} ${host} ${target}`);
      }
    }
  }
  assert.equal(child.exitCode, null, 'the emulator is still running');
  assert.equal((await fetch(`http://127.0.0.1:${ready.ports.arm}/subscriptions?api-version=2022-12-01`, { headers: { authorization: 'Bearer globalstack-local-token' } })).status, 200);
});
