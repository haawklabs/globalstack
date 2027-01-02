import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { connect as tlsConnect } from 'node:tls';
import rhea from 'rhea';
import { createGrader, verifyActivityPage } from '../../../apps/emulator/grader.mjs';
import { createLocalCertificate } from '../../core/src/local-certificate.mjs';
import { sqlServerImage } from '../../azure-data-plane/src/azure-sql-gateway.mjs';
import { renderOfficialEmulatorCompose } from '../../azure-data-plane/src/official-emulator-compose.mjs';
import { createMessagingEngine, eventHubsEmulatorConfig, MessagingEngineDisabledError, messagingEmulatorImages, messagingNamespaceLimit,
  serviceBusEmulatorConfig } from '../../azure-data-plane/src/messaging-emulators.mjs';

test('the SQL gateway and messaging sidecars use the same pinned SQL Server build', () => {
  assert.match(sqlServerImage, /^mcr\.microsoft\.com\/mssql\/server@sha256:[a-f0-9]{64}$/);
  assert.equal(messagingEmulatorImages.sql, sqlServerImage);
  const compose = renderOfficialEmulatorCompose();
  for (const service of ['service-bus-sql', 'event-hubs-sql']) {
    assert.ok(compose.includes('  ' + service + ':\n    image: ' + sqlServerImage + '\n'));
  }
});

const enabledEnv = { GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1', GLOBALSTACK_ACCEPT_MICROSOFT_EULA: 'Y' };
const sb = name => `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.ServiceBus/namespaces/${name}`;
const eh = name => `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.EventHub/namespaces/${name}`;

function fakeStore() {
  const resources = new Map();
  const put = (id, type, properties = {}) => {
    const resource = { id, type, name: id.split('/providers/')[1].split('/').filter((_, index) => index > 1 && index % 2 === 0).join('/'), properties };
    resources.set(id.toLowerCase(), resource);
    return resource;
  };
  return { resources, put, remove: id => resources.delete(id.toLowerCase()) };
}

function fakeDocker({ running = true } = {}) {
  const calls = [], networks = new Map();
  const docker = async args => {
    calls.push(args);
    if (args[0] === 'run') networks.set(args[args.indexOf('--name') + 1], args[args.indexOf('--network') + 1]);
    if (args[0] === 'inspect' && args[2].includes('Networks')) return JSON.stringify({ [networks.get(args[3])]: { IPAddress: '127.0.0.1' } });
    if (args[0] === 'inspect') return running ? 'true\n' : 'false\n';
    return '';
  };
  return { docker, calls };
}

async function echoServer(t) {
  const sockets = new Set();
  const server = createServer(socket => { sockets.add(socket); socket.pipe(socket); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return server.address().port;
}

function engineFor(t, { store = fakeStore(), env = enabledEnv, docker = fakeDocker(), probe = async () => true, backendPorts, signingKey,
  startTimeoutMs = 2000, recordConnection } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'gs-messaging-'));
  const reports = [], logs = [];
  const engine = createMessagingEngine({ store, directory, env, docker: docker.docker, probe, backendPorts, signingKey, startTimeoutMs, debounceMs: 10, recordConnection,
    report: message => reports.push(message), log: message => logs.push(message), checkBridge: async () => {}, checkDisk: async () => {} });
  t.after(async () => { await engine.dispose().catch(() => {}); engine.amqpsServer?.close(); rmSync(directory, { recursive: true, force: true }); });
  return { engine, store, docker, reports, logs, directory };
}

const roundTrip = (port, text) => new Promise((resolve, reject) => {
  const socket = connect(port, '127.0.0.1', () => socket.write(text));
  socket.once('data', data => { socket.destroy(); resolve(String(data)); });
  socket.once('error', reject);
});

function amqpError(options) {
  return new Promise((resolve, reject) => {
    const container = rhea.create_container();
    const connection = container.connect({ ...options, reconnect: false });
    const timer = setTimeout(() => reject(new Error('no AMQP close')), 5000);
    connection.on('connection_close', context => { clearTimeout(timer); resolve(context.connection.error); });
    connection.on('connection_error', context => { clearTimeout(timer); resolve(context.connection.error); });
    connection.on('disconnected', () => {});
  });
}

test('Service Bus entities deployed through ARM become the emulator configuration, clamped to its limits', () => {
  const store = fakeStore();
  store.put(sb('orders'), 'Microsoft.ServiceBus/namespaces');
  store.put(`${sb('orders')}/queues/work`, 'Microsoft.ServiceBus/namespaces/queues', { lockDuration: 'PT10M', maxDeliveryCount: 5,
    defaultMessageTimeToLive: 'P10675199DT2H48M5.4775807S', requiresSession: true, forwardTo: 'missing', duplicateDetectionHistoryTimeWindow: 'PT10M' });
  store.put(`${sb('orders')}/queues/archive`, 'Microsoft.ServiceBus/namespaces/queues', { forwardDeadLetteredMessagesTo: 'work' });
  store.put(`${sb('orders')}/topics/events`, 'Microsoft.ServiceBus/namespaces/topics', { requiresDuplicateDetection: true });
  store.put(`${sb('orders')}/topics/events/subscriptions/all`, 'Microsoft.ServiceBus/namespaces/topics/subscriptions', {});
  store.put(`${sb('orders')}/topics/events/subscriptions/red`, 'Microsoft.ServiceBus/namespaces/topics/subscriptions', {});
  store.put(`${sb('orders')}/topics/events/subscriptions/red/rules/color`, 'Microsoft.ServiceBus/namespaces/topics/subscriptions/rules',
    { filterType: 'SqlFilter', sqlFilter: { sqlExpression: "color = 'red'" }, action: { sqlExpression: 'SET seen = 1' } });
  store.put(`${sb('orders')}/topics/events/subscriptions/all/rules/byid`, 'Microsoft.ServiceBus/namespaces/topics/subscriptions/rules',
    { filterType: 'CorrelationFilter', correlationFilter: { correlationId: 'c1', properties: { region: 'eu' } } });
  store.put(`${sb('other')}/queues/elsewhere`, 'Microsoft.ServiceBus/namespaces/queues');
  const [namespace] = serviceBusEmulatorConfig(store, sb('orders')).UserConfig.Namespaces;
  assert.equal(namespace.Name, 'sbemulatorns');
  assert.deepEqual(namespace.Queues.map(queue => queue.Name), ['archive', 'work']);
  assert.deepEqual(namespace.Queues[1].Properties, { DeadLetteringOnMessageExpiration: false, DefaultMessageTimeToLive: 'PT1H', ForwardDeadLetteredMessagesTo: '',
    ForwardTo: '', LockDuration: 'PT5M', MaxDeliveryCount: 5, RequiresSession: true, DuplicateDetectionHistoryTimeWindow: 'PT10M', RequiresDuplicateDetection: false });
  assert.equal(namespace.Queues[0].Properties.ForwardDeadLetteredMessagesTo, 'work');
  assert.deepEqual(namespace.Topics[0].Properties, { DefaultMessageTimeToLive: 'PT1H', DuplicateDetectionHistoryTimeWindow: 'PT20S', RequiresDuplicateDetection: true });
  const [all, red] = namespace.Topics[0].Subscriptions;
  assert.deepEqual(all.Rules, [{ Name: 'byid', Properties: { FilterType: 'Correlation', CorrelationFilter: { CorrelationId: 'c1', Properties: { region: 'eu' } } } }]);
  assert.deepEqual(red.Rules, [{ Name: 'color', Properties: { FilterType: 'Sql', SqlFilter: { SqlExpression: "color = 'red'" }, Action: { SqlExpression: 'SET seen = 1' } } }]);
  for (let index = 0; index < 50; index += 1) store.put(`${sb('orders')}/queues/q${index}`, 'Microsoft.ServiceBus/namespaces/queues');
  assert.throws(() => serviceBusEmulatorConfig(store, sb('orders')), /at most 50 queues and topics/);
});

test('event hubs and consumer groups become the Event Hubs emulator configuration', () => {
  const store = fakeStore();
  store.put(`${eh('telemetry')}/eventhubs/readings`, 'Microsoft.EventHub/namespaces/eventhubs', { partitionCount: 64 });
  store.put(`${eh('telemetry')}/eventhubs/readings/consumergroups/$Default`, 'Microsoft.EventHub/namespaces/eventhubs/consumergroups');
  store.put(`${eh('telemetry')}/eventhubs/readings/consumergroups/analytics`, 'Microsoft.EventHub/namespaces/eventhubs/consumergroups');
  store.put(`${eh('telemetry')}/eventhubs/audit`, 'Microsoft.EventHub/namespaces/eventhubs', { partitionCount: 1 });
  const config = eventHubsEmulatorConfig(store, eh('telemetry')).UserConfig, [namespace] = config.NamespaceConfig;
  assert.deepEqual(config.LoggingConfig, { Type: 'Console' }, 'the Event Hubs emulator exits unless the logging block sits inside UserConfig');
  assert.deepEqual(namespace, { Type: 'EventHub', Name: 'emulatorNs1', Entities: [{ Name: 'audit', PartitionCount: 1, ConsumerGroups: [] },
    { Name: 'readings', PartitionCount: 32, ConsumerGroups: [{ Name: 'analytics' }] }] });
  for (let index = 0; index < 9; index += 1) store.put(`${eh('telemetry')}/eventhubs/h${index}`, 'Microsoft.EventHub/namespaces/eventhubs');
  assert.throws(() => eventHubsEmulatorConfig(store, eh('telemetry')), /at most 10 event hubs/);
});

test('without both opt-ins nothing runs and the data plane fails closed naming both variables', async t => {
  for (const env of [{}, { GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1' }, { GLOBALSTACK_ACCEPT_MICROSOFT_EULA: 'Y' }, { GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1', GLOBALSTACK_ACCEPT_MICROSOFT_EULA: 'yes' }]) {
    const docker = fakeDocker();
    const { engine, store, reports } = engineFor(t, { env, docker });
    assert.equal(engine.enabled, false);
    assert.equal(engine.amqpsServer, null);
    assert.equal(engine.describe(), null);
    const namespace = store.put(sb('orders'), 'Microsoft.ServiceBus/namespaces');
    engine.sync({ resource: namespace });
    engine.sync({ resource: namespace });
    engine.sync({ resource: store.put(`${sb('orders')}/queues/q`, 'Microsoft.ServiceBus/namespaces/queues') });
    engine.sync({ resource: store.put(eh('stream'), 'Microsoft.EventHub/namespaces') });
    assert.equal(reports.length, 2);
    for (const message of reports) {
      assert.match(message, /GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1/);
      assert.match(message, /GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y/);
    }
    assert.throws(() => engine.endpoint(sb('orders')), error => error instanceof MessagingEngineDisabledError
      && /GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1/.test(error.message) && /GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y/.test(error.message));
    assert.deepEqual(docker.calls, []);
  }
});

test('a namespace starts its emulator lazily, forwards AMQP, follows entity changes and is removed on delete', async t => {
  const amqp = await echoServer(t), kafka = await echoServer(t);
  const docker = fakeDocker();
  const { engine, store, directory, logs } = engineFor(t, { docker, backendPorts: { amqp, kafka } });
  assert.deepEqual(docker.calls, []);
  const namespace = store.put(sb('orders'), 'Microsoft.ServiceBus/namespaces');
  store.put(`${sb('orders')}/queues/first`, 'Microsoft.ServiceBus/namespaces/queues');
  await engine.sync({ resource: namespace });
  assert.equal(engine.sync({ resource: namespace }), null);
  const [network, sql, removeOld, emulator] = docker.calls;
  assert.deepEqual(network.slice(0, 3), ['network', 'create', '--internal']);
  assert.match(network.at(-1), /^gs-sb-[a-f0-9]{12}-net$/);
  assert.ok(network.includes('globalstack.managed=service-bus'));
  assert.equal(sql.at(-1), messagingEmulatorImages.sql);
  assert.ok(!sql.some(arg => /^MSSQL_SA_PASSWORD=/.test(arg)), 'the SQL password is passed through the environment, not the command line');
  assert.deepEqual(removeOld.slice(0, 2), ['rm', '-f']);
  assert.equal(emulator.at(-1), messagingEmulatorImages.serviceBus);
  assert.ok(emulator.includes('ACCEPT_EULA=Y') && emulator.includes('--internal') === false);
  assert.match(emulator[emulator.indexOf('--name') + 1], /^gs-sb-[a-f0-9]{12}-emulator$/);
  const configFile = emulator[emulator.indexOf('-v') + 1].split(':')[0];
  assert.ok(configFile.startsWith(directory));
  assert.deepEqual(JSON.parse(readFileSync(configFile, 'utf8')).UserConfig.Namespaces[0].Queues.map(queue => queue.Name), ['first']);

  const described = engine.describe().namespaces[0];
  assert.deepEqual({ name: described.name, kind: described.kind, state: described.state }, { name: 'orders', kind: 'serviceBus', state: 'ready' });
  assert.equal(described.kafkaPort, undefined);
  assert.equal(engine.endpoint(sb('orders')).amqpPort, described.amqpPort);
  assert.match(logs.join('\n'), /orders is ready: AMQP at orders\.servicebus\.windows\.net.*UseDevelopmentEmulator=true/);
  assert.equal(await roundTrip(described.amqpPort, 'hello'), 'hello');

  const held = connect(described.amqpPort, '127.0.0.1');
  await once(held, 'connect');
  held.write('x'); await once(held, 'data');
  const heldClosed = once(held, 'close');
  const before = docker.calls.length;
  const queue = store.put(`${sb('orders')}/queues/second`, 'Microsoft.ServiceBus/namespaces/queues');
  engine.sync({ resource: queue });
  engine.sync({ resource: store.put(`${sb('orders')}/authorizationRules/app`, 'Microsoft.ServiceBus/namespaces/authorizationRules') });
  await engine.settled(sb('orders'));
  await heldClosed;
  const restarted = docker.calls.slice(before);
  assert.deepEqual(restarted.map(args => args[0]), ['rm', 'run', 'inspect']);
  assert.deepEqual(JSON.parse(readFileSync(configFile, 'utf8')).UserConfig.Namespaces[0].Queues.map(queue => queue.Name), ['first', 'second']);
  assert.equal(engine.describe().namespaces[0].amqpPort, described.amqpPort, 'the loopback port stays across emulator restarts');

  store.remove(queue.id);
  engine.unsync({ resource: queue });
  await engine.settled(sb('orders'));
  assert.deepEqual(JSON.parse(readFileSync(configFile, 'utf8')).UserConfig.Namespaces[0].Queues.map(queue => queue.Name), ['first']);

  const removed = docker.calls.length;
  await engine.unsync({ resource: namespace });
  const cleanup = docker.calls.slice(removed);
  assert.deepEqual(cleanup.map(args => args.slice(0, 2).join(' ')), ['rm -f', 'rm -f', 'network rm']);
  assert.match(cleanup[0][2], /-emulator$/);
  assert.match(cleanup[1][2], /-sql$/);
  assert.throws(() => readFileSync(configFile));
  assert.deepEqual(engine.describe().namespaces, []);
  await assert.rejects(roundTrip(described.amqpPort, 'gone'));
});

test('an Event Hubs namespace runs with Azurite and also forwards its Kafka port', async t => {
  const amqp = await echoServer(t), kafka = await echoServer(t);
  const docker = fakeDocker();
  const grader = createGrader({ settings: { token: 'test-only', snapshotLimit: 0 } });
  const { engine, store } = engineFor(t, { docker, backendPorts: { amqp, kafka }, recordConnection: grader.recordConnection });
  store.put(`${eh('stream')}/eventhubs/readings`, 'Microsoft.EventHub/namespaces/eventhubs', { partitionCount: 2 });
  await engine.sync({ resource: store.put(eh('stream'), 'Microsoft.EventHub/namespaces') });
  const runs = docker.calls.filter(args => args[0] === 'run');
  assert.equal(runs[0].at(-1), messagingEmulatorImages.azurite);
  assert.equal(runs[1].at(-1), messagingEmulatorImages.eventHubs);
  assert.ok(runs[1].includes(`BLOB_SERVER=${runs[0][runs[0].indexOf('--name') + 1]}`));
  assert.ok(runs[1].some(arg => arg.endsWith(':/Eventhubs_Emulator/ConfigFiles/Config.json:ro')));
  const { namespaces: [described] } = engine.describe();
  assert.equal(described.kind, 'eventHubs');
  assert.equal(await roundTrip(described.kafkaPort, 'kafka'), 'kafka');
  assert.equal(await roundTrip(described.amqpPort, 'amqp'), 'amqp');
  await engine.dispose();
  const { page } = grader.log.seal({});
  const activity = page({});
  assert.ok(verifyActivityPage(activity));
  const connections = activity.entries.filter(entry => entry.protocol).sort((a, b) => a.protocol.localeCompare(b.protocol));
  assert.deepEqual(connections.map(({ protocol, listener, resourceId, principal, accepted, bytesIn, bytesOut }) =>
    [protocol, listener, resourceId, principal, accepted, bytesIn, bytesOut]), [
    ['amqp', 'amqp', eh('stream'), null, true, 4, 4], ['kafka', 'kafka', eh('stream'), null, true, 5, 5],
  ]);
});

test('a namespace whose emulator does not start fails closed with an AMQP error and no container is left', async t => {
  const docker = fakeDocker({ running: false });
  const { engine, store, reports } = engineFor(t, { docker, probe: async () => false });
  await engine.sync({ resource: store.put(sb('broken'), 'Microsoft.ServiceBus/namespaces') });
  const [described] = engine.describe().namespaces;
  assert.equal(described.state, 'failed');
  assert.match(described.error, /exited during startup/);
  assert.match(reports.join('\n'), /Service Bus namespace broken is not available/);
  const error = await amqpError({ host: '127.0.0.1', port: described.amqpPort });
  assert.equal(error.condition, 'amqp:internal-error');
  assert.match(error.description, /Service Bus namespace broken is not available: .*exited during startup/);
  await engine.dispose();
  const removed = docker.calls.filter(args => args[0] === 'rm' || args[0] === 'network' && args[1] === 'rm').map(args => args.at(-1));
  for (const name of docker.calls.filter(args => args[0] === 'run').map(args => args[args.indexOf('--name') + 1])) assert.ok(removed.includes(name), name);
  assert.ok(removed.some(name => name.endsWith('-net')));
});

test('a missing image is never pulled: the namespace fails with the command to run, and deploying it again retries', async t => {
  const docker = fakeDocker();
  let present = false;
  const run = async args => {
    if (args[0] === 'run' && !present) { docker.calls.push(args); throw Object.assign(new Error('docker run failed'), { stderr: `Unable to find image '${args.at(-1)}' locally` }); }
    return docker.docker(args);
  };
  const { engine, store } = engineFor(t, { docker: { docker: run }, backendPorts: { amqp: 1, kafka: 1 } });
  const namespace = store.put(sb('orders'), 'Microsoft.ServiceBus/namespaces');
  await engine.sync({ resource: namespace });
  const [failed] = engine.describe().namespaces;
  assert.equal(failed.state, 'failed');
  assert.ok(failed.error.includes(`does not pull images: run "docker pull ${messagingEmulatorImages.sql}"`), failed.error);
  for (const args of docker.calls.filter(args => args[0] === 'run')) assert.deepEqual(args.slice(1, 4), ['-d', '--pull', 'never']);
  present = true;
  assert.equal(engine.sync({ resource: namespace }), null);
  await engine.settled(sb('orders'));
  const [retried] = engine.describe().namespaces;
  assert.equal(retried.state, 'ready');
  assert.match(retried.connectionString, /^Endpoint=sb:\/\/127\.0\.0\.1:\d+;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;$/);
  assert.equal(docker.calls.filter(args => args[0] === 'network' && args[1] === 'create').length, 1);
  assert.deepEqual(docker.calls.filter(args => args[0] === 'run').map(args => args.at(-1)), [messagingEmulatorImages.sql, messagingEmulatorImages.sql, messagingEmulatorImages.serviceBus]);
});

test(`at most ${messagingNamespaceLimit} namespaces of a kind run at once`, async t => {
  const docker = fakeDocker();
  const { engine, store } = engineFor(t, { docker, backendPorts: { amqp: 1, kafka: 1 } });
  for (let index = 0; index <= messagingNamespaceLimit; index += 1) await engine.sync({ resource: store.put(sb(`ns${index}`), 'Microsoft.ServiceBus/namespaces') });
  const states = engine.describe().namespaces.map(item => item.state);
  assert.deepEqual(states, [...Array(messagingNamespaceLimit).fill('ready'), 'failed']);
  assert.match(engine.describe().namespaces.at(-1).error, new RegExp(`at most ${messagingNamespaceLimit} Service Bus namespaces`));
});

test('the AMQPS listener routes by the Azure host name and refuses unknown namespaces with an AMQP error', async t => {
  const amqp = await echoServer(t);
  const authority = createLocalCertificate({ names: ['localhost'] });
  const { engine, store } = engineFor(t, { backendPorts: { amqp, kafka: 1 }, signingKey: () => authority.key });
  await engine.sync({ resource: store.put(sb('orders'), 'Microsoft.ServiceBus/namespaces') });
  engine.amqpsServer.listen(0, '127.0.0.1');
  await once(engine.amqpsServer, 'listening');
  const port = engine.amqpsServer.address().port;
  const echoed = await new Promise((resolve, reject) => {
    const socket = tlsConnect({ port, host: '127.0.0.1', servername: 'orders.servicebus.windows.net', ca: authority.cert }, () => socket.write('secure'));
    socket.once('data', data => { socket.destroy(); resolve(String(data)); });
    socket.once('error', reject);
  });
  assert.equal(echoed, 'secure');
  const error = await amqpError({ host: '127.0.0.1', port, transport: 'tls', servername: 'nothere.servicebus.windows.net', ca: authority.cert });
  assert.equal(error.condition, 'amqp:not-found');
  assert.match(error.description, /No Service Bus or Event Hubs namespace named nothere/);
  await assert.rejects(new Promise((resolve, reject) => {
    const socket = tlsConnect({ port, host: '127.0.0.1', servername: 'example.com', ca: authority.cert }, resolve);
    socket.once('error', reject);
  }));
});

test('disposing the engine, as a grader reset does, removes every namespace', async t => {
  const docker = fakeDocker();
  const { engine, store } = engineFor(t, { docker, backendPorts: { amqp: 1, kafka: 1 } });
  await engine.sync({ resource: store.put(sb('a'), 'Microsoft.ServiceBus/namespaces') });
  await engine.sync({ resource: store.put(eh('b'), 'Microsoft.EventHub/namespaces') });
  await engine.dispose();
  const created = docker.calls.filter(args => args[0] === 'run').map(args => args[args.indexOf('--name') + 1]);
  const removed = docker.calls.filter(args => args[0] === 'rm').map(args => args.at(-1));
  for (const name of created) assert.ok(removed.includes(name), name);
  assert.equal(docker.calls.filter(args => args[0] === 'network' && args[1] === 'rm').length, 2);
  assert.equal(engine.sync({ resource: store.put(sb('c'), 'Microsoft.ServiceBus/namespaces') }), null);
});
