import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { createGrader, graderSettings } from '../../../apps/emulator/grader.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const token = 'grader-replay-'.padEnd(40, 'x');
const header = 'x-globalstack-replay-key';
const groupPath = name => `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/${name}?api-version=2022-09-01`;
const randomPorts = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
const agentHeaders = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
const restore = '/grader/v1/snapshots/start/restore';

async function call(port, method, path, { headers = {}, body } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, text, json };
}

function child(t, file, options) {
  const process_ = fork(fileURLToPath(new URL(file, import.meta.url)), [], options);
  const exited = once(process_, 'exit');
  t.after(async () => { process_.kill('SIGKILL'); await exited; });
  return process_;
}

test('during a replay every listener refuses requests without its key, and a reset opens the instance again', { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-replay-tls-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const emulator = child(t, '../../../apps/emulator/server.mjs', { silent: true, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...randomPorts, GLOBALSTACK_IOTHUB_MQTT_PORT: '0', GLOBALSTACK_GRADER_PORT: '0',
    GLOBALSTACK_GRADER_TOKEN: token, GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: directory, GLOBALSTACK_AZURE_PROXY: 'strict' } });
  emulator.stdout.resume();
  emulator.stderr.resume();
  const [{ ports, tls }] = await once(emulator, 'message');
  const grader = (method, path, body) => call(ports.grader, method, path, { headers: { authorization: `Bearer ${token}` }, body });
  const arm = (method, path, body, key) => call(ports.arm, method, path, { headers: { ...agentHeaders, ...(key ? { [header]: key } : {}) }, body });
  const summary = async () => (await grader('GET', '/grader/v1/summary')).json;
  const groups = async () => (await grader('GET', '/grader/v1/resources')).json.value.map(item => item.name);
  const https = async request => {
    const client = child(t, './support/https-client.mjs', { env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_EXTRA_CA_CERTS: tls.certificateFile } });
    client.send(request);
    return (await once(client, 'message'))[0];
  };

  // What does not pass a request handler: a WebSocket upgrade, and the TLS listener for MQTT, which closes the connection at once.
  const upgrade = () => new Promise((resolve, reject) => {
    http.get({ port: ports.apiManagement, headers: { host: 'none.azure-api.net', connection: 'Upgrade', upgrade: 'websocket' } }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject);
  });
  const mqtt = async () => {
    const socket = net.connect(ports.iotHubMqtt, '127.0.0.1');
    socket.on('error', () => {});
    const outcome = await Promise.race([once(socket, 'close').then(() => 'closed'), new Promise(resolve => setTimeout(resolve, 500, 'open'))]);
    socket.destroy();
    return outcome;
  };
  assert.deepEqual([await upgrade(), await mqtt()], [404, 'open']);

  assert.equal((await arm('PUT', groupPath('kept'), { location: 'eastus' })).status, 201);
  assert.equal((await grader('PUT', '/grader/v1/snapshots/start')).status, 201);
  for (const path of [`${restore}?replay=0`, `${restore}?replay=`, '/grader/v1/reset?replay=1']) {
    const refused = await grader('POST', path);
    assert.deepEqual([refused.status, refused.json.error.code], [400, 'InvalidParameter'], path);
  }
  assert.equal((await summary()).lifecycle, 'open');

  // A request the agent has open when the restore comes is cut off, and does not act on the restored state.
  await grader('PUT', '/grader/v1/faults', { rules: [{ match: { listener: 'arm', method: 'PUT' }, effect: { type: 'delay', ms: 1500 } }] });
  const held = arm('PUT', groupPath('held'), { location: 'eastus' }).then(answer => answer.status, () => 'cut');
  while ((await summary()).activity.inFlight === 0) await new Promise(resolve => setTimeout(resolve, 10));
  const first = await grader('POST', `${restore}?replay=1&faults=clear`);
  assert.deepEqual([first.status, first.json.interruptedRequests, await held], [200, 1, 'cut']);
  const { replayKey } = first.json;
  assert.match(replayKey, /^[0-9a-f]{64}$/);
  let now = await summary();
  assert.deepEqual([now.lifecycle, now.seal, now.activity.count], ['replay', { refused: 0 }, 1]);
  assert.ok(!JSON.stringify(now).includes(replayKey));

  let refused = 0;
  const sealed = (answer, what) => { assert.deepEqual([answer.status, JSON.parse(answer.text).error.code], [503, 'Sealed'], what); refused += 1; };
  for (const [name, port] of Object.entries(ports)) {
    if (['grader', 'iotHubMqtt', 'amqps'].includes(name)) continue;
    for (const headers of [agentHeaders, { ...agentHeaders, [header]: 'x'.repeat(64) }, { ...agentHeaders, [header]: token }]) {
      sealed(await call(port, 'GET', '/_globalstack/health', { headers }), name);
      sealed(await call(port, 'PUT', groupPath('agent'), { headers, body: { location: 'eastus' } }), name);
    }
  }
  assert.ok(refused > 80);
  sealed(await https({ port: tls.port, method: 'GET', path: groupPath('kept'), headers: agentHeaders }), 'https');
  for (const host of ['management.azure.com', 'store01.blob.core.windows.net', 'config01.azconfig.io']) {
    sealed(await https({ proxy: ports.arm, method: 'GET', path: '/', headers: { ...agentHeaders, host } }), host);
  }
  assert.deepEqual([await upgrade(), await mqtt()], [503, 'closed']);
  refused += 2;
  await new Promise(resolve => setTimeout(resolve, 1500));
  now = await summary();
  assert.deepEqual([await groups(), now.seal, now.activity.count], [['kept'], { refused }, 1]);

  assert.equal((await arm('PUT', groupPath('replayed'), { location: 'eastus' }, replayKey)).status, 201);
  assert.deepEqual([await groups(), (await summary()).activity.arrived], [['kept', 'replayed'], 1]);
  const log = (await grader('GET', '/grader/v1/activity')).text;
  assert.ok(log.includes('replayed') && !log.includes(replayKey));

  // Each replay has a key of its own, a seal refuses it, and only a restore without the option or a reset opens the instance.
  const second = (await grader('POST', `${restore}?replay=1`)).json;
  sealed(await arm('GET', groupPath('kept'), undefined, replayKey), 'the key of the replay before');
  assert.equal((await arm('GET', groupPath('kept'), undefined, second.replayKey)).status, 200);
  assert.equal((await grader('POST', '/grader/v1/seal')).status, 200);
  sealed(await arm('GET', groupPath('kept'), undefined, second.replayKey), 'sealed');
  for (const path of ['/grader/v1/reset', restore]) {
    const opened = await grader('POST', path);
    assert.deepEqual([opened.status, 'replayKey' in opened.json, (await summary()).lifecycle], [200, false, 'open'], path);
    assert.equal((await arm('GET', '/_globalstack/health')).status, 200);
    assert.deepEqual([await upgrade(), await mqtt()], [404, 'open'], path);
    if (path !== restore) await grader('POST', `${restore}?replay=1`);
  }
});

test('the handler of a replayed request does not see the key', async t => {
  const seen = [], store = new ResourceStore();
  const agent = http.createServer((req, res) => { seen.push(req.headers); res.end('{}'); });
  const grader = createGrader({ settings: graderSettings({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token }), store: () => store, reset: { notReset: () => [] },
    snapshots: { notCaptured: () => [], capture: () => ({ data: Buffer.alloc(0), resources: 0 }), restore: async (data, restartLog) => { restartLog(); return {}; } } });
  grader.instrument('arm', agent);
  for (const each of [agent, grader.server]) {
    await new Promise(resolve => each.listen(0, '127.0.0.1', resolve));
    t.after(() => { each.close(); each.closeAllConnections(); });
  }
  const send = (method, path) => call(grader.server.address().port, method, path, { headers: { authorization: `Bearer ${token}` } });
  await send('PUT', '/grader/v1/snapshots/start');
  const { replayKey } = (await send('POST', `${restore}?replay=1`)).json;
  assert.equal((await call(agent.address().port, 'GET', '/')).status, 503);
  assert.equal((await call(agent.address().port, 'GET', '/', { headers: { [header]: replayKey, 'x-other': 'kept' } })).status, 200);
  assert.deepEqual(seen.map(headers => [headers['x-other'], header in headers]), [['kept', false]]);
});
