import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { createLocalCertificate } from '../../core/src/local-certificate.mjs';
import { fixedPorts } from './support/fixed-ports.mjs';

const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));

// A container that waits for a healthy emulator reads the certificate once, so health must not come first.
test('health and the certificate route answer 503 until the HTTPS listener is open', { timeout: 60000, skip: process.platform === 'win32' }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'globalstack-starting-'));
  const { GLOBALSTACK_ARM_PORT: port } = await fixedPorts({ GLOBALSTACK_ARM_PORT: '0' });
  const { cert, key } = createLocalCertificate(), certFile = join(folder, 'cert.pem'), keyFile = join(folder, 'key.pem');
  await writeFile(keyFile, key);
  // Reading a pipe waits for its writer, which holds the start before the HTTPS listener.
  execFileSync('mkfifo', [certFile]);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `const { endpoints } = await import(${JSON.stringify(server)}); process.send(endpoints.arm.port);`], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { PATH: process.env.PATH, HOME: folder, ...Object.fromEntries(endpointDefinitions.map(({ env }) => [env, '0'])), GLOBALSTACK_IOTHUB_MQTT_PORT: 'off',
      GLOBALSTACK_ARM_PORT: port, GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_CERT_FILE: certFile, GLOBALSTACK_TLS_KEY_FILE: keyFile },
  });
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  t.after(async () => { child.kill('SIGKILL'); await rm(folder, { recursive: true, force: true }); });
  const get = path => fetch(`http://127.0.0.1:${port}${path}`);
  let early;
  while (!early) { assert.equal(child.exitCode, null, errors); early = await get('/_globalstack/health').catch(() => delay(20)); }
  assert.deepEqual([early.status, early.headers.get('retry-after'), (await early.json()).status], [503, '1', 'starting']);
  const certificate = await get('/_globalstack/tls/certificate');
  assert.deepEqual([certificate.status, (await certificate.json()).error.code], [503, 'Starting']);
  const ready = once(child, 'message');
  await writeFile(certFile, cert);
  await ready;
  assert.equal((await get('/_globalstack/health')).status, 200);
  assert.equal(await (await get('/_globalstack/tls/certificate')).text(), cert);
});
