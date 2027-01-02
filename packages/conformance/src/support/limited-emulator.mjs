import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../../../apps/emulator/endpoints.mjs';
import { fixedPorts } from './fixed-ports.mjs';

const token = 'shape-test-'.padEnd(40, 'x');
export const subscriptionId = '00000000-0000-0000-0000-000000000000';
export const group = `/subscriptions/${subscriptionId}/resourceGroups/shape`;
export const provider = path => `${group}/providers/${path}`;

/** One request; a connection that breaks gives status null. */
export function send(port, method, path, { host, headers = {}, body, signal } = {}) {
  return new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port, method, path, agent: false, signal,
      headers: { ...(host ? { host } : {}), ...headers, ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }) } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', error => resolve({ status: null, text: error.message }));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json; try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve({ status: res.statusCode, text: '' }); });
    req.setTimeout(120_000, () => req.destroy(new Error('timed out')));
    req.on('error', error => resolve({ status: null, text: error.message }));
    req.end(body);
  });
}

/** An emulator in a process of its own, so that a body that kills it cannot end the test run. `settings` adds to its environment. */
export async function emulator(t, settings = {}) {
  const ports = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
  const child = fork(fileURLToPath(new URL('../../../../apps/emulator/server.mjs', import.meta.url)), [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: ['--max-old-space-size=256'],
    env: await fixedPorts({ PATH: process.env.PATH, HOME: process.env.HOME, ...ports, GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, GLOBALSTACK_OUTBOUND: 'deny', ...settings }) });
  let errors = '';
  child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-4000); });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); } });
  const [ready] = await Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw new Error(errors); })]);
  const local = { authorization: `Bearer ${settings.GLOBALSTACK_AZURE_ACCESS_TOKEN ?? 'globalstack-local-token'}`, 'content-type': 'application/json' };
  const env = { ports: ready.ports, tls: ready.tls };
  env.arm = (method, path, version, body) => send(env.ports.arm, method, `${path}?api-version=${version}`, { headers: local, body: typeof body === 'object' ? JSON.stringify(body) : body });
  env.call = (listener, method, path, host, body, headers = {}) => send(env.ports[listener], method, path, { host, body, headers: { ...local, ...headers } });
  env.grader = (path, method = 'GET') => send(env.ports.grader, method, `/grader/v1${path}`, { headers: { authorization: `Bearer ${token}` } });
  env.healthy = async what => {
    assert.deepEqual([child.exitCode, child.signalCode], [null, null], `${what}: the emulator stopped\n${errors.slice(0, 1500)}`);
    const times = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const started = performance.now();
      assert.equal((await env.grader('/summary')).status, 200, what);
      times.push(performance.now() - started);
    }
    assert.ok(Math.min(...times) < 1000, `${what}: the grader took ${times.map(Math.round)} ms`);
  };
  env.ok = async (...args) => { const made = await env.arm(...args); assert.ok(made.status >= 200 && made.status < 300, `${args[1]}: ${made.status} ${made.text}`); return made; };
  await env.ok('PUT', group, '2022-09-01', { location: 'eastus' });
  return env;
}
