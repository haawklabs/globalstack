import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ServiceBusClient } from '@azure/service-bus';
import rhea from 'rhea';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { messagingEmulatorImages } from '../../azure-data-plane/src/messaging-emulators.mjs';
import { microsoftEulaAccepted } from '../../azure-data-plane/src/microsoft-eula.mjs';

const exec = promisify(execFile);
const docker = process.env.GLOBALSTACK_TEST_DOCKER === '1';
const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-messaging';
const bus = `${group}/providers/Microsoft.ServiceBus/namespaces/gs-msg-bus`, hubs = `${group}/providers/Microsoft.EventHub/namespaces/gs-msg-hubs`;
const busApi = 'api-version=2022-10-01-preview', hubsApi = 'api-version=2024-01-01';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const within = (promise, ms, what) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out: ${what}`)), ms); })]).finally(() => clearTimeout(timer));
};

function call(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port, method, path, headers: { authorization: 'Bearer globalstack-local-token',
      ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => { let parsed = null; try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; } resolve({ status: res.statusCode, body: parsed }); });
    });
    req.setTimeout(30000, () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
    req.end(payload);
  });
}

async function startEmulator(t, env = {}) {
  const child = fork(fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url)), [], { silent: true,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...Object.fromEntries(endpointDefinitions.map(definition => [definition.env, '0'])),
      GLOBALSTACK_IOTHUB_MQTT_PORT: 'off', ...env } });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) { stream.setEncoding('utf8'); stream.on('data', chunk => { output = (output + chunk).slice(-20000); }); }
  const exited = once(child, 'exit');
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode) return;
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 90000);
    try { await exited; } finally { clearTimeout(force); }
  };
  // Containers and networks carry the process that started them, so only this emulator's are ever listed or removed.
  const owned = async kind => {
    const args = kind === 'network' ? ['network', 'ls'] : ['ps', '-a'];
    const { stdout } = await exec('docker', [...args, '--filter', 'label=globalstack.owner', '--format', `{{.${kind === 'network' ? 'Name' : 'Names'}}} {{.Label "globalstack.owner"}} {{.Label "globalstack.managed"}}`]);
    return stdout.split('\n').map(line => line.split(' ')).filter(([name, owner, managed]) => /^gs-(sb|eh)-/.test(name ?? '') && owner?.split('/')[1] === String(child.pid)
      && ['service-bus', 'event-hubs'].includes(managed)).map(([name]) => name).sort();
  };
  t.after(async () => {
    await stop();
    for (const name of await owned('container')) await exec('docker', ['rm', '-f', name]).catch(() => {});
    for (const name of await owned('network')) await exec('docker', ['network', 'rm', name]).catch(() => {});
  });
  const ready = await Promise.race([once(child, 'message').then(([message]) => message),
    exited.then(([code]) => { throw new Error(`Emulator exited before readiness (${code}): ${output}`); })]);
  return { ports: ready.ports, tls: ready.tls, stop, owned, output: () => output, arm: (method, path, body) => call(ready.ports.arm, method, path, body) };
}

function sasToken(audience, keyName, key) {
  const expiry = Math.floor(Date.now() / 1000) + 600, encoded = encodeURIComponent(audience);
  return `SharedAccessSignature sr=${encoded}&sig=${encodeURIComponent(createHmac('sha256', key).update(`${encoded}\n${expiry}`).digest('base64'))}&se=${expiry}&skn=${keyName}`;
}
const parse = connectionString => Object.fromEntries(connectionString.split(';').filter(Boolean).map(part => [part.slice(0, part.indexOf('=')), part.slice(part.indexOf('=') + 1)]));

/** An AMQP 1.0 connection authorized the way the Azure SDKs do it: ANONYMOUS SASL, then a SAS token put to $cbs. */
async function amqp(options, { connectionString, entity }) {
  const { Endpoint, SharedAccessKeyName, SharedAccessKey } = parse(connectionString);
  const connection = rhea.create_container({ id: `gs-test-${Math.random().toString(16).slice(2)}` }).connect({ reconnect: false, ...options });
  const failed = new Promise((_, reject) => {
    const fail = context => reject(Object.assign(new Error(`${context.connection?.error?.condition ?? 'disconnected'}: ${context.connection?.error?.description ?? context.error?.message ?? ''}`),
      { condition: context.connection?.error?.condition }));
    for (const name of ['connection_error', 'connection_close', 'disconnected']) connection.on(name, fail);
  });
  failed.catch(() => {});
  const link = (item, kind) => new Promise((_, reject) => item.once(`${kind}_error`, context => reject(new Error(`${context[kind].error?.condition}: ${context[kind].error?.description}`))));
  const step = (promise, what, ...others) => within(Promise.race([promise, failed, ...others]), 20000, what);
  try {
    await step(once(connection, 'connection_open'), 'AMQP open');
    const sender = connection.open_sender({ target: { address: '$cbs' } }), receiver = connection.open_receiver({ source: { address: '$cbs' }, target: { address: 'cbs-reply' } });
    await step(Promise.all([once(sender, 'sendable'), once(receiver, 'receiver_open')]), 'CBS links');
    const audience = `${Endpoint.replace(/\/?$/, '/')}${entity}`;
    const reply = once(receiver, 'message');
    sender.send({ message_id: 'put-token', reply_to: 'cbs-reply', application_properties: { operation: 'put-token', type: 'servicebus.windows.net:sastoken', name: audience },
      body: sasToken(audience, SharedAccessKeyName, SharedAccessKey) });
    const [{ message }] = await step(reply, 'CBS reply');
    assert.ok([200, 202].includes(message.application_properties['status-code']), `CBS answered ${message.application_properties['status-code']}`);
  } catch (error) { connection.close(); throw error; }
  return {
    async send(address, body) {
      const sender = connection.open_sender({ target: { address } }), broken = link(sender, 'sender');
      broken.catch(() => {});
      await step(once(sender, 'sendable'), `sender to ${address}`, broken);
      const settled = new Promise((resolve, reject) => { sender.once('accepted', resolve); sender.once('rejected', () => reject(new Error('The message was rejected'))); });
      sender.send({ body });
      await step(settled, `send to ${address}`, broken);
      sender.close();
    },
    async receive(source, wanted = () => true) {
      const receiver = connection.open_receiver({ source, credit_window: 10 }), broken = link(receiver, 'receiver');
      broken.catch(() => {});
      const found = new Promise(resolve => receiver.on('message', context => { context.delivery.accept(); if (wanted(context.message.body)) resolve(context.message.body); }));
      try { return await step(found, `receive from ${source.address}`, broken); } finally { receiver.close(); }
    },
    close: () => connection.close(),
  };
}

async function queueRoundTrip(options, connectionString, queue, text) {
  const client = await amqp(options, { connectionString, entity: queue });
  try { await client.send(queue, text); return await client.receive({ address: queue }); } finally { client.close(); }
}
async function hubRoundTrip(options, connectionString, hub, text, consumerGroup = '$Default') {
  const client = await amqp(options, { connectionString, entity: hub });
  try {
    await client.send(`${hub}/Partitions/0`, text);
    // Reads the partition from its start and skips events of earlier round trips.
    return await client.receive({ address: `${hub}/ConsumerGroups/${consumerGroup}/Partitions/0`, filter: rhea.filter.selector("amqp.annotation.x-opt-offset > '-1'") }, body => body === text);
  } finally { client.close(); }
}
async function eventually(task, ms, what) {
  const deadline = Date.now() + ms;
  for (let last; ; ) {
    try { return await task(); } catch (error) { last = error; }
    if (Date.now() > deadline) throw new Error(`${what}: ${last.message}`);
    await sleep(2000);
  }
}

// Namespace creation can return before its children are writable.
async function waitForNamespace(arm, path) {
  await eventually(async () => {
    const result = await arm('GET', path);
    assert.equal(result.status, 200);
    assert.equal(result.body.properties.provisioningState, 'Succeeded');
  }, 30000, 'Namespace provisioning did not complete');
}

test('without both opt-ins a namespace is a management record only and no container starts', { skip: !docker, timeout: 120000 }, async t => {
  for (const env of [{}, { GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1' }, { GLOBALSTACK_ACCEPT_MICROSOFT_EULA: 'Y' }]) {
    const tlsDirectory = mkdtempSync(join(tmpdir(), 'gs-msg-tls-'));
    t.after(() => rmSync(tlsDirectory, { recursive: true, force: true }));
    const emulator = await startEmulator(t, { GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: tlsDirectory, ...env });
    assert.equal(emulator.ports.amqps, undefined);
    assert.equal((await emulator.arm('PUT', `${group}?api-version=2021-04-01`, { location: 'eastus' })).status, 201);
    assert.ok((await emulator.arm('PUT', `${bus}?${busApi}`, { location: 'eastus', sku: { name: 'Standard' } })).status < 300);
    await waitForNamespace(emulator.arm, `${bus}?${busApi}`);
    assert.ok((await emulator.arm('PUT', `${bus}/queues/work?${busApi}`, { properties: {} })).status < 300);
    assert.ok((await emulator.arm('PUT', `${hubs}?${hubsApi}`, { location: 'eastus', sku: { name: 'Standard' } })).status < 300);
    await waitForNamespace(emulator.arm, `${hubs}?${hubsApi}`);
    await sleep(1500);
    const health = (await emulator.arm('GET', '/_globalstack/health')).body;
    assert.equal(health.messaging, undefined);
    assert.equal((await emulator.arm('GET', `${bus}/queues/work?${busApi}`)).status, 200);
    for (const label of ['Service Bus namespace gs-msg-bus', 'Event Hubs namespace gs-msg-hubs']) assert.ok(emulator.output().includes(label), emulator.output());
    assert.match(emulator.output(), /GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1 and GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y/);
    assert.match(emulator.output(), /management record only/);
    assert.deepEqual([...await emulator.owned('container'), ...await emulator.owned('network')], []);
    await emulator.stop();
  }
});

test('the default process serves Service Bus and Event Hubs namespaces on Microsoft\'s emulators', { skip: !docker, timeout: 900000 }, async t => {
  if (!microsoftEulaAccepted()) { t.skip('Set GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y after reading the license terms to run this test'); return; }
  for (const image of Object.values(messagingEmulatorImages)) {
    try { await exec('docker', ['image', 'inspect', image, '--format', '{{.Id}}']); }
    catch { t.skip(`The image ${image} is not present locally`); return; }
  }
  const tlsDirectory = mkdtempSync(join(tmpdir(), 'gs-msg-tls-'));
  t.after(() => rmSync(tlsDirectory, { recursive: true, force: true }));
  const emulator = await startEmulator(t, { GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1', GLOBALSTACK_ACCEPT_MICROSOFT_EULA: 'Y', GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: tlsDirectory });
  const { arm } = emulator;
  assert.ok(emulator.ports.amqps > 0);
  const namespaces = async () => (await arm('GET', '/_globalstack/health')).body.messaging.namespaces;
  const ready = (kind, ms = 300000) => eventually(async () => {
    const found = (await namespaces()).find(item => item.kind === kind);
    assert.equal(found?.state, 'ready', found?.error ?? `${kind} is ${found?.state}`);
    return found;
  }, ms, `${kind} did not become ready`);

  assert.equal((await arm('PUT', `${group}?api-version=2021-04-01`, { location: 'eastus' })).status, 201);
  assert.deepEqual(await emulator.owned('container'), [], 'nothing runs before a namespace exists');
  const started = Date.now();
  assert.ok((await arm('PUT', `${bus}?${busApi}`, { location: 'eastus', sku: { name: 'Standard' } })).status < 300);
  await waitForNamespace(arm, `${bus}?${busApi}`);
  assert.ok((await arm('PUT', `${bus}/queues/work?${busApi}`, { properties: { lockDuration: 'PT30S' } })).status < 300);
  assert.ok((await arm('PUT', `${hubs}?${hubsApi}`, { location: 'eastus', sku: { name: 'Standard' } })).status < 300);
  await waitForNamespace(arm, `${hubs}?${hubsApi}`);
  assert.ok((await arm('PUT', `${hubs}/eventhubs/readings?${hubsApi}`, { properties: { partitionCount: 2 } })).status < 300);
  const hubsNamespace = await ready('eventHubs');
  t.diagnostic(`Event Hubs namespace ready after ${Math.round((Date.now() - started) / 1000)} s`);
  const busNamespace = await ready('serviceBus');
  t.diagnostic(`Service Bus namespace ready after ${Math.round((Date.now() - started) / 1000)} s`);
  const containers = await emulator.owned('container');
  assert.equal(containers.length, 4);
  assert.deepEqual(containers.map(name => name.replace(/-[a-f0-9]{12}-/, '-')), ['gs-eh-azurite', 'gs-eh-emulator', 'gs-sb-emulator', 'gs-sb-sql']);
  assert.equal((await emulator.owned('network')).length, 2);
  t.diagnostic(`memory: ${(await exec('docker', ['stats', '--no-stream', '--format', '{{.Name}} {{.MemUsage}}', ...containers])).stdout.trim().split('\n').join('; ')}`);
  const published = (await exec('docker', ['inspect', '--format', '{{.HostConfig.PortBindings}}{{.HostConfig.NetworkMode}}', ...containers])).stdout.trim().split('\n');
  for (const line of published) assert.match(line, /^map\[\]gs-(sb|eh)-[a-f0-9]{12}-net$/, 'no container publishes a port or joins another network');

  // listKeys gives the Azure-shaped connection string; the health document gives the loopback one.
  const busKeys = (await arm('POST', `${bus}/authorizationRules/RootManageSharedAccessKey/listKeys?${busApi}`)).body;
  const hubsKeys = (await arm('POST', `${hubs}/authorizationRules/RootManageSharedAccessKey/listKeys?${hubsApi}`)).body;
  assert.equal(parse(busKeys.primaryConnectionString).Endpoint, 'sb://gs-msg-bus.servicebus.windows.net/');
  assert.equal(parse(hubsKeys.primaryConnectionString).Endpoint, 'sb://gs-msg-hubs.servicebus.windows.net/');
  assert.match(busNamespace.connectionString, /^Endpoint=sb:\/\/127\.0\.0\.1:\d+;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;$/);
  const loopback = namespace => ({ host: '127.0.0.1', port: namespace.amqpPort, hostname: '127.0.0.1' });
  const ca = readFileSync(emulator.tls.certificateFile);
  const byName = name => ({ host: '127.0.0.1', port: emulator.ports.amqps, transport: 'tls', servername: `${name}.servicebus.windows.net`, hostname: `${name}.servicebus.windows.net`, ca });

  assert.equal(await queueRoundTrip(loopback(busNamespace), busNamespace.connectionString, 'work', 'loopback'), 'loopback');
  assert.equal(await queueRoundTrip(byName('gs-msg-bus'), busKeys.primaryConnectionString, 'work', 'by name'), 'by name');
  assert.equal(await queueRoundTrip(byName('gs-msg-bus'), busKeys.secondaryConnectionString, 'work', 'secondary'), 'secondary');
  assert.equal(await hubRoundTrip(loopback(hubsNamespace), hubsNamespace.connectionString, 'readings', 'loopback'), 'loopback');
  assert.equal(await hubRoundTrip(byName('gs-msg-hubs'), hubsKeys.primaryConnectionString, 'readings', 'by name'), 'by name');

  // The JavaScript SDK, unmodified, on the loopback connection string.
  const local = new ServiceBusClient(busNamespace.connectionString, { retryOptions: { maxRetries: 0, timeoutInMs: 20000 } });
  try {
    await local.createSender('work').sendMessages({ body: { via: 'sdk loopback' } });
    const [message] = await local.createReceiver('work', { receiveMode: 'receiveAndDelete' }).receiveMessages(1, { maxWaitTimeInMs: 20000 });
    assert.deepEqual(message?.body, { via: 'sdk loopback' });
  } finally { await local.close(); }

  // The same SDK on the listKeys connection string. The client connects to <namespace>.servicebus.windows.net:5671; this stands in for
  // a hosts entry and a trusted local certificate by sending that connection to the test's AMQPS port.
  const connectTls = tls.connect;
  tls.connect = (port, host, options, callback) => {
    assert.deepEqual([port, host], [5671, 'gs-msg-bus.servicebus.windows.net']);
    return connectTls({ ...options, host: '127.0.0.1', port: emulator.ports.amqps, servername: host, ca }, callback);
  };
  const named = new ServiceBusClient(busKeys.primaryConnectionString, { retryOptions: { maxRetries: 0, timeoutInMs: 20000 } });
  try {
    await named.createSender('work').sendMessages({ body: { via: 'sdk by name' } });
    const [message] = await named.createReceiver('work', { receiveMode: 'receiveAndDelete' }).receiveMessages(1, { maxWaitTimeInMs: 20000 });
    assert.deepEqual(message?.body, { via: 'sdk by name' });
  } finally { tls.connect = connectTls; await named.close(); }

  // A name that is not deployed is refused with an AMQP error, not forwarded.
  await assert.rejects(amqp(byName('gs-msg-absent'), { connectionString: busKeys.primaryConnectionString, entity: 'work' }),
    error => error.condition === 'amqp:not-found' && /No Service Bus or Event Hubs namespace named gs-msg-absent/.test(error.message));

  // Entity changes restart the emulator with the new entities; the loopback port stays.
  assert.ok((await arm('PUT', `${bus}/queues/second?${busApi}`, { properties: {} })).status < 300);
  assert.ok((await arm('PUT', `${hubs}/eventhubs/readings/consumergroups/analytics?${hubsApi}`, { properties: {} })).status < 300);
  const resync = Date.now();
  assert.equal(await eventually(() => queueRoundTrip(loopback(busNamespace), busNamespace.connectionString, 'second', 'resynced'), 240000, 'the new queue never became usable'), 'resynced');
  t.diagnostic(`Service Bus queue added and usable after ${Math.round((Date.now() - resync) / 1000)} s`);
  assert.equal(await eventually(() => hubRoundTrip(loopback(hubsNamespace), hubsNamespace.connectionString, 'readings', 'group', 'analytics'), 240000, 'the new consumer group never became usable'), 'group');
  assert.equal((await ready('serviceBus')).amqpPort, busNamespace.amqpPort);
  assert.ok((await arm('DELETE', `${bus}/queues/second?${busApi}`)).status < 300);
  await eventually(async () => { await assert.rejects(queueRoundTrip(loopback(busNamespace), busNamespace.connectionString, 'second', 'gone')); await ready('serviceBus', 0); }, 240000, 'the deleted queue stayed usable');
  assert.equal(await queueRoundTrip(loopback(busNamespace), busNamespace.connectionString, 'work', 'still here'), 'still here');
  assert.deepEqual(await emulator.owned('container'), containers, 'a restart replaces the emulator container under the same name and keeps the sidecar');

  // Deleting a namespace removes its containers and network. Stopping the process removes the rest.
  assert.ok((await arm('DELETE', `${bus}?${busApi}`)).status < 300);
  await eventually(async () => {
    assert.deepEqual((await emulator.owned('container')).map(name => name.slice(0, 5)), ['gs-eh', 'gs-eh']);
    assert.deepEqual((await emulator.owned('network')).map(name => name.slice(0, 5)), ['gs-eh']);
  }, 60000, 'the Service Bus containers were not removed');
  assert.deepEqual((await namespaces()).map(item => item.kind), ['eventHubs']);
  await assert.rejects(queueRoundTrip(loopback(busNamespace), busNamespace.connectionString, 'work', 'deleted'));
  assert.equal(await hubRoundTrip(loopback(hubsNamespace), hubsNamespace.connectionString, 'readings', 'unaffected'), 'unaffected');
  await emulator.stop();
  assert.deepEqual([...await emulator.owned('container'), ...await emulator.owned('network')], []);
});
