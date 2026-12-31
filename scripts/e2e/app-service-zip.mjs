// Deploys zip packages to a Python web app and runs them in real containers. Usage: npm run e2e:app-service-zip
// Needs the stack image in the local Docker store (nothing is pulled) and the host policy for Docker workloads.
import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { endpointDefinitions } from '../../apps/emulator/endpoints.mjs';
import { checkBridgePolicy } from '../../packages/azure-data-plane/src/bridge-policy.mjs';
import { resolveLocalImage } from '../../packages/azure-data-plane/src/default-workloads.mjs';
import { request, subscriptionId, token, zip } from '../../packages/conformance/src/app-service-fixture.mjs';
import { appServiceStacks } from '../../packages/core/src/app-service-sites.mjs';

const exec = promisify(execFile);
const group = `/subscriptions/${subscriptionId}/resourceGroups/app-service-zip`, web = `${group}/providers/Microsoft.Web`;
const lists = { container: ['ps', '-a'], network: ['network', 'ls'] };
const removals = { container: ['rm', '-f'], network: ['network', 'rm'] };
const emulators = [];

async function labelled(kind) {
  const { stdout } = await exec('docker', [...lists[kind], '--filter', 'label=globalstack.owner', '--format', '{{.ID}} {{.Label "globalstack.owner"}}'], { timeout: 30000 });
  return stdout.split('\n').filter(Boolean).map(line => { const [id, ...owner] = line.split(' '); return { id, owner: owner.join(' ') }; });
}

async function startEmulator({ workloads }) {
  const before = new Set();
  if (workloads) for (const kind of Object.keys(lists)) for (const { id } of await labelled(kind)) before.add(id);
  const state = await mkdtemp(join(tmpdir(), 'gs-app-service-zip-'));
  const { PATH, HOME, GLOBALSTACK_WORKLOAD_GATEWAY } = process.env;
  const child = fork(fileURLToPath(new URL('../../apps/emulator/server.mjs', import.meta.url)), [], { cwd: state, silent: true, env: { PATH, HOME,
    ...Object.fromEntries(endpointDefinitions.map(({ env }) => [env, '0'])), GLOBALSTACK_IOTHUB_MQTT_PORT: 'off', GLOBALSTACK_STATE_DIR: state,
    ...(GLOBALSTACK_WORKLOAD_GATEWAY ? { GLOBALSTACK_WORKLOAD_GATEWAY } : {}), ...(workloads ? { GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1' } : {}) } });
  let stderr = '', ports, stopping;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  child.stdout.resume();
  const exited = once(child, 'exit');
  // Containers and networks this emulator process started.
  const owned = async kind => (await labelled(kind)).filter(({ id, owner }) => !before.has(id) && owner.startsWith(`${hostname()}/${child.pid}/`)).map(({ id }) => id);
  async function shutdown() {
    try {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
      if (await Promise.race([exited, wait(30000, 'late', { ref: false })]) === 'late') { child.kill('SIGKILL'); await exited; }
      const left = [];
      if (workloads) {
        for (const kind of Object.keys(lists)) {
          for (const id of await owned(kind)) { left.push(`${kind} ${id}`); await exec('docker', [...removals[kind], id], { timeout: 30000 }); }
        }
      }
      return left;
    } finally { await rm(state, { recursive: true, force: true }); }
  }
  const emulator = { owned, stderr: () => stderr, stop: () => stopping ??= shutdown() };
  emulators.push(emulator);
  ({ ports } = await Promise.race([once(child, 'message').then(([message]) => message),
    exited.then(([code]) => { throw new Error(`The emulator exited before it was ready (${code}).`); })]));

  const call = (port, path, options) => Promise.race([request(`http://127.0.0.1:${port}`, path, options),
    wait(90000, null, { ref: false }).then(() => { throw new Error(`No answer from ${options.host ?? 'the management API'} for ${path}`); })]);
  emulator.arm = async (method, path, body) => {
    const response = await call(ports.arm, `${path}?api-version=2024-11-01`, { method, headers: { ...token, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    assert.ok(response.status < 300, `${method} ${path}: ${response.status} ${response.text}`);
  };
  emulator.scm = (method, path, body) => call(ports.functions, path, { method, host: 'zip.scm.azurewebsites.net', headers: token, body });
  emulator.serves = async version => {
    let page;
    for (const end = Date.now() + 40000; Date.now() < end; await wait(500)) {
      page = await call(ports.functions, '/', { host: 'zip.azurewebsites.net' });
      if (page.text === version) return;
    }
    assert.fail(`Expected ${version}, got ${page.status} ${page.text}`);
  };
  await emulator.arm('PUT', group, { location: 'swedencentral' });
  await emulator.arm('PUT', `${web}/serverfarms/plan`, { location: 'swedencentral', kind: 'linux', sku: { name: 'S1', tier: 'Standard' }, properties: { reserved: true } });
  await emulator.arm('PUT', `${web}/sites/zip`, { location: 'swedencentral', kind: 'app,linux', properties: { serverFarmId: `${web}/serverfarms/plan`,
    siteConfig: { linuxFxVersion: 'PYTHON|3.12', appCommandLine: 'python app.py', appSettings: [{ name: 'WEBSITES_CONTAINER_START_TIME_LIMIT', value: '20' }] } } });
  return emulator;
}

const page = version => zip({ 'app.py': `import os
from http.server import BaseHTTPRequestHandler, HTTPServer
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'${version}')
HTTPServer(('0.0.0.0', int(os.environ['PORT'])), Handler).serve_forever()
` });

async function step(name, run) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { console.error(`FAIL ${name}`); throw error; }
}

async function main() {
  await step('the stack image is local and the host policy is in place', async () => {
    await resolveLocalImage(appServiceStacks['python|3.12'].image);
    await checkBridgePolicy();
  });
  const app = await startEmulator({ workloads: true });
  await step('an async deployment stays pending, then succeeds and serves', async () => {
    const accepted = await app.scm('POST', '/api/zipdeploy?isAsync=true', page('v1'));
    assert.equal(accepted.status, 202, accepted.text);
    const status = new URL(accepted.headers.location).pathname;
    let result = await app.scm('GET', status);
    assert.deepEqual([result.status, result.json.complete, result.json.status], [202, false, 0], result.text);
    for (const end = Date.now() + 60000; Date.now() < end; await wait(500)) {
      result = await app.scm('GET', status);
      if (result.json.complete) break;
      assert.equal(result.status, 202);
    }
    assert.deepEqual([result.json.complete, result.json.status], [true, 4], result.text);
    await app.serves('v1');
  });
  await step('a synchronous deployment replaces it', async () => {
    const answer = await app.scm('POST', '/api/zipdeploy', page('v2'));
    assert.equal(answer.status, 200, answer.text);
    await app.serves('v2');
  });
  await step('a worker that exits fails the deployment with the reason, and the previous version serves again', async () => {
    const answer = await app.scm('POST', '/api/zipdeploy', zip({ 'app.py': 'raise SystemExit(3)\n' }));
    assert.equal(answer.status, 400, answer.text);
    assert.match(answer.json.error.message, /did not respond to HTTP pings/);
    assert.deepEqual((await app.scm('GET', '/api/deployments')).json.map(item => [item.status, item.active]), [[3, false], [4, true], [4, false]]);
    await app.serves('v2');
    assert.equal((await app.owned('container')).length, 1);
  });
  await step('a stopped app stores the package and runs it after the start', async () => {
    await app.arm('POST', `${web}/sites/zip/stop`);
    const answer = await app.scm('POST', '/api/zipdeploy', page('v3'));
    assert.equal(answer.status, 200, answer.text);
    await app.arm('POST', `${web}/sites/zip/start`);
    await app.serves('v3');
  });
  await step('no container or network is left after the stop', async () => assert.deepEqual(await app.stop(), []));
  await step('without Docker workloads a deployment answers 501', async () => {
    const off = await startEmulator({ workloads: false });
    const answer = await off.scm('POST', '/api/zipdeploy', page('v1'));
    assert.deepEqual([answer.status, answer.json.error.code], [501, 'GlobalStackAppServiceWorkersDisabled']);
  });
}

async function cleanUp() {
  for (const result of await Promise.allSettled(emulators.map(emulator => emulator.stop()))) {
    if (result.status === 'rejected') { console.error(`Cleanup failed: ${result.reason.message}`); process.exitCode = 1; }
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => cleanUp().finally(() => process.exit(1)));

try { await main(); }
catch (error) {
  console.error(error.message);
  for (const emulator of emulators) if (emulator.stderr()) console.error(emulator.stderr());
  process.exitCode = 1;
} finally { await cleanUp(); }
console.log(`App Service zip E2E ${process.exitCode ? 'failed' : 'passed'}`);
process.exit();
