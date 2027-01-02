import assert from 'node:assert/strict';
import { once } from 'node:events';
import { duplexPair, Readable } from 'node:stream';
import { test } from 'node:test';
import { connect as tlsConnect } from 'node:tls';
import { activityRequests, createGrader, verifyActivityPage } from '../../../apps/emulator/grader.mjs';
import { createWorld } from '../../../apps/emulator/world.mjs';
import { createAzureSqlGateway } from '../../azure-data-plane/src/azure-sql-gateway.mjs';
import { createIotHubMqttServer } from '../../azure-data-plane/src/iot-hub-mqtt.mjs';
import { createSasToken, IotHubRouter } from '../../azure-data-plane/src/iot-hub-router.mjs';
import { createRedisGateway } from '../../azure-data-plane/src/redis-gateway.mjs';
import { buildPrelogin, clientLogin, doneToken, MessageReader, packets, packetType, parseLogin7, parseTokens, sqlBatchPayload, sqlBatchText } from '../../azure-data-plane/src/tds-protocol.mjs';
import { createLocalCertificate, sqlCertificateNames } from '../../core/src/local-certificate.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const token = 'grader-connection-tests'.padEnd(40, 'x');
const operation = 'GlobalStack/grader/connection';

function fixture(settings = {}) {
  const store = new ResourceStore();
  const grader = createGrader({ settings: { token, snapshotLimit: 0, ...settings }, store: () => store,
    reset: { notReset: () => [], run: async restart => { restart(); return {}; } },
    snapshots: { notCaptured: () => [], capture: () => ({ data: Buffer.alloc(0), resources: 0 }),
      restore: async (_data, restart) => { restart(); return {}; } } });
  const request = (method, url, authorized = true) => new Promise(resolve => {
    const req = Object.assign(Readable.from([]), { method, url, headers: { host: 'localhost', ...(authorized ? { authorization: 'Bearer ' + token } : {}) } });
    const res = { req, writeHead(status) { this.statusCode = status; return this; },
      end(text) { resolve({ status: this.statusCode, body: JSON.parse(text) }); } };
    grader.server.emit('request', req, res);
  });
  async function sealed() {
    const receipt = await request('POST', '/grader/v1/seal?drainMs=0');
    assert.equal(receipt.status, 200);
    const { status, body: page } = await request('GET', '/grader/v1/seal/activity');
    assert.equal(status, 200);
    assert.equal(page.head, receipt.body.head);
    assert.ok(verifyActivityPage(page));
    assert.equal(activityRequests(page.entries).orphans, 0);
    return page;
  }
  return { grader, store, request, sealed };
}

const connectionEntries = page => page.entries.filter(entry => entry.operation === operation);

test('MQTT and AMQPS refuse TCP connections before TLS in replay and reopen after reset', { timeout: 3000 }, async t => {
  const { grader, request } = fixture({ snapshotLimit: 1 });
  const previousEnv = process.env;
  const env = { GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1', GLOBALSTACK_ACCEPT_MICROSOFT_EULA: 'Y' };
  t.after(() => { process.env = previousEnv; });
  process.env = { ...previousEnv, ...env };
  const world = await createWorld({ env, grader, iotHubTls: {}, tlsRequested: true });
  t.after(() => world.dispose());
  const listeners = ['amqps', 'iotHubMqtt'];
  const connect = name => {
    const [client, socket] = duplexPair();
    let reads = false;
    socket.on('newListener', event => { if (event === 'data') reads = true; });
    try {
      world.servers[name].emit('connection', socket);
      return { destroyed: socket.destroyed, reads };
    } finally { client.destroy(); socket.destroy(); }
  };
  for (const name of listeners) assert.deepEqual(connect(name), { destroyed: false, reads: true }, name);
  assert.equal((await request('PUT', '/grader/v1/snapshots/start')).status, 201);
  assert.equal((await request('POST', '/grader/v1/snapshots/start/restore?replay=1')).status, 200);
  for (const [index, name] of listeners.entries()) {
    assert.deepEqual(connect(name), { destroyed: true, reads: false }, name);
    const { body: summary } = await request('GET', '/grader/v1/summary');
    assert.deepEqual([summary.seal.refused, summary.activity.count], [index + 1, 1], name);
  }
  assert.equal((await request('POST', '/grader/v1/reset')).status, 200);
  for (const name of listeners) assert.deepEqual(connect(name), { destroyed: false, reads: true }, name);
});

test('MQTT copies the bounded device ID from the CONNECT username for recording', t => {
  const router = new IotHubRouter();
  const host = 'devices.azure-devices.net', deviceId = 'd'.repeat(128);
  const oversized = deviceId + 'd';
  router.registerHub({ hubName: 'devices' });
  router.hub('devices').devices.set(deviceId, {});
  router.hub('devices').devices.set(oversized, {});
  const from = t.mock.method(Buffer, 'from');
  const records = [];
  for (const id of [deviceId, oversized]) {
    router.authenticateDevice({ clientId: id, username: host + '/' + id + '/?' + 'q'.repeat(30000), sasToken: 'invalid' },
      (...args) => records.push(args));
  }
  const copied = from.mock.calls.filter(({ arguments: [, encoding] }) => encoding === 'utf16le')
    .map(({ result }) => result.toString('utf16le'));
  from.mock.restore();
  assert.deepEqual(records, [['devices', deviceId], ['devices', null]]);
  assert.deepEqual(copied, [deviceId]);
});

test('MQTT queue traffic and refused device login appear in the sealed chain', { timeout: 3000 }, async () => {
  const { grader, request, sealed } = fixture();
  const router = new IotHubRouter(), hubName = 'orders-hub', host = hubName + '.azure-devices.net';
  const resourceId = '/groups/test/providers/Microsoft.Devices/IotHubs/' + hubName;
  const key = Buffer.from('test device key').toString('base64');
  const credential = createSasToken({ resourceUri: host + '/devices/scanner', key });
  router.registerHub({ hubName, resourceId });
  router.hub(hubName).devices.set('scanner', { authentication: { type: 'sas', symmetricKey: { primaryKey: key } } });
  const mqtt = createIotHubMqttServer({ tls: {}, recordConnection: grader.recordConnection, router });
  const str = value => Buffer.concat([Buffer.from([0, Buffer.byteLength(value)]), Buffer.from(value)]);
  const frame = (type, body) => Buffer.concat([Buffer.from(body.length < 128
    ? [type, body.length] : [type, 128 | (body.length % 128), body.length >> 7]), body]);
  for (const accepted of [true, false]) {
    const [client, socket] = duplexPair();
    socket.setNoDelay = () => {};
    const closed = once(socket, 'close');
    try {
      mqtt.emit('secureConnection', socket);
      client.write(frame(0x10, Buffer.concat([str('MQTT'), Buffer.from([4, 0xc2, 0, 30]), str('scanner'),
        str(host + '/scanner/'), str(accepted ? credential : 'bad-device-credential')])));
      if (accepted) {
        assert.deepEqual((await once(client, 'data'))[0], Buffer.from([0x20, 2, 0, 0]));
        client.write(frame(0x32, Buffer.concat([str('devices/scanner/messages/events'), Buffer.from([0, 1]), Buffer.from('private message')])));
        assert.deepEqual((await once(client, 'data'))[0], Buffer.from([0x40, 2, 0, 1]));
        client.write(frame(0xe0, Buffer.alloc(0)));
      }
      await closed;
    } finally { client.destroy(); socket.destroy(); }
  }
  assert.deepEqual(router.listTelemetry(hubName).map(message => message.body), ['private message']);
  assert.equal((await request('GET', '/grader/v1/activity', false)).status, 401);
  const page = await sealed();
  assert.deepEqual(connectionEntries(page).map(({ protocol, listener, resourceId, principal, accepted }) =>
    [protocol, listener, resourceId, principal, accepted]), [
    ['mqtt', 'iotHubMqtt', resourceId, 'scanner', true],
    ['mqtt', 'iotHubMqtt', resourceId, 'scanner', false],
  ]);
  assert.ok(!JSON.stringify(page).includes(credential));
  assert.doesNotMatch(JSON.stringify(page), /private message|device-credential|SharedAccessSignature/);
});

test('Redis forwarding and firewall refusal are sealed and reset independently', { timeout: 3000 }, async t => {
  const { grader, store, request, sealed } = fixture();
  const id = '/groups/test/providers/microsoft.cache/redis/demo';
  const cache = { id, name: 'demo', type: 'Microsoft.Cache/redis', properties: {} };
  const keys = { primaryKey: 'private cache key' };
  store.resources.set(id, cache);
  store.listServiceKeys = () => keys;
  const gateway = createRedisGateway({ store, recordConnection: grader.recordConnection, start: async () => ({
    configure: async () => {}, stop: async () => {},
    connect() {
      const [backend, peer] = duplexPair();
      backend.pipe(backend);
      return peer;
    },
  }) });
  t.after(() => gateway.dispose());
  const connect = () => {
    const [client, socket] = duplexPair();
    Object.assign(socket, { servername: 'demo.redis.localhost', remoteAddress: '127.0.0.1', bytesRead: 7, bytesWritten: 9 });
    t.after(() => { socket.destroy(); client.destroy(); });
    return { client, socket, pending: gateway.attach(socket) };
  };
  const allowed = connect();
  await allowed.pending;
  allowed.client.write('private command');
  assert.equal(String((await once(allowed.client, 'data'))[0]), 'private command');
  cache.properties.publicNetworkAccess = 'Disabled';
  const refused = connect(), closed = once(refused.socket, 'close');
  await refused.pending;
  await closed;
  const page = await sealed();
  assert.ok(allowed.socket.destroyed);
  assert.deepEqual(connectionEntries(page).map(({ protocol, resourceId, accepted, bytesIn, bytesOut }) =>
    [protocol, resourceId, accepted, bytesIn, bytesOut]), [
    ['redis', id, false, 7, 9], ['redis', id, true, 7, 9],
  ]);
  for (const entry of connectionEntries(page)) assert.ok(Date.parse(entry.startedAt) <= Date.parse(entry.endedAt));
  assert.doesNotMatch(JSON.stringify(page), /private cache key|private command/);
  const afterSeal = connect();
  await afterSeal.pending;
  assert.ok(afterSeal.socket.destroyed);
  assert.deepEqual((await request('GET', '/grader/v1/seal/activity')).body, page);
  assert.equal((await request('POST', '/grader/v1/reset')).status, 200);
  assert.deepEqual(connectionEntries(await sealed()), []);
});

test('TDS query traffic and refused login appear in the sealed chain', { timeout: 5000 }, async t => {
  const { grader, store, sealed } = fixture();
  const id = '/groups/test/providers/microsoft.sql/servers/demo', db = id + '/databases/orders';
  const type = 'Microsoft.Sql/servers';
  store.resources.set(id, { id, type, name: 'demo', properties: { administratorLogin: 'operator', administratorLoginPassword: 'local-test-credential' } });
  store.resources.set(db, { id: db, type: type + '/databases', name: 'orders', properties: {} });
  store.resources.set(id + '/firewallrules/local', { id: id + '/firewallrules/local', type: type + '/firewallRules',
    properties: { startIpAddress: '127.0.0.1', endIpAddress: '127.0.0.1' } });
  const tls = createLocalCertificate({ names: sqlCertificateNames });
  const queries = [];
  const engineLogins = [];
  const gateway = createAzureSqlGateway({ store, tls, recordConnection: grader.recordConnection,
    trust: { jwks: { keys: [] } }, engines: { ready: async () => {}, engine: async () => ({ user: 'sa', password: 'engine-test-credential' }) },
    async openSession({ login }) {
      const { userName } = parseLogin7(login);
      engineLogins.push(userName);
      const [socket, engine] = duplexPair();
      t.after(() => engine.destroy());
      if (userName !== 'sa') return { socket, ok: false, errors: [] };
      const reader = new MessageReader(engine);
      void reader.read().then(({ payload }) => {
        queries.push(sqlBatchText(payload));
        engine.write(packets(packetType.response, doneToken(0)));
      });
      return { socket, reader: new MessageReader(socket), ok: true, tokens: [],
        response: { payload: Buffer.concat([Buffer.from([0xad, 0, 0]), doneToken(0)]) } };
    },
  });
  for (const [allowed, login, password] of [[true, 'operator', 'local-test-credential'],
    [false, 'operator', 'wrong-test-credential'], [false, 'unknown', 'wrong-test-credential']]) {
    const [client, raw] = duplexPair();
    raw.setNoDelay = () => {};
    raw.remoteAddress = '127.0.0.1';
    const closed = once(raw, 'close');
    gateway.emit('connection', raw);
    const host = 'demo.sql.localhost';
    const socket = tlsConnect({ socket: client, servername: host, ca: tls.cert, ALPNProtocols: ['tds/8.0'] });
    const reader = new MessageReader(socket);
    try {
      await once(socket, 'secureConnect');
      socket.write(packets(packetType.prelogin, buildPrelogin([])));
      await reader.read();
      socket.write(packets(packetType.login7, clientLogin({ userName: login, password,
        database: 'orders', serverName: host })));
      assert.equal(parseTokens((await reader.read()).payload).tokens[0].type, allowed ? 0xad : 0xaa);
      if (allowed) {
        socket.write(packets(packetType.sqlBatch, sqlBatchPayload('SELECT 42')));
        assert.deepEqual((await reader.read()).payload, doneToken(0));
      }
    } finally { socket.destroy(); raw.destroy(); }
    await closed;
  }
  assert.deepEqual(queries, ['SELECT 42']);
  assert.deepEqual(engineLogins, ['sa', 'unknown']);
  const page = await sealed();
  assert.deepEqual(connectionEntries(page).map(({ protocol, listener, resourceId, principal, accepted }) =>
    [protocol, listener, resourceId, principal, accepted]), [
    ['tds', 'sql', db, 'operator', true], ['tds', 'sql', db, null, false], ['tds', 'sql', db, null, false],
  ]);
  assert.doesNotMatch(JSON.stringify(page), /test-credential|SELECT 42/);
});

test('connection admission shares entry and byte limits without evicting earlier evidence', { timeout: 3000 }, async () => {
  for (const settings of [{ limit: 5 }, { maxBytes: 9000 }]) {
    const { grader, request, sealed } = fixture(settings);
    const earlier = grader.log.mark({ operation: 'earlier evidence' });
    const open = [];
    for (let i = 0; i < 4; i++) {
      const [client, socket] = duplexPair();
      const record = grader.recordConnection(socket, 'kafka', 'kafka');
      if (!record) { socket.destroy(); client.destroy(); continue; }
      record('x'.repeat(1024), 'password=private', true);
      open.push([client, socket]);
    }
    assert.equal(open.length, settings.maxBytes ? 1 : 3);
    const refused = grader.log.summary().unrecordedConnections;
    assert.equal(refused, 4 - open.length);
    const page = await sealed();
    assert.equal(page.dropped, 0);
    assert.equal(page.entries[0].hash, earlier.hash);
    assert.equal(page.entries.at(-1).cutConnections, open.length);
    assert.equal(page.entries.at(-1).unrecordedConnections ?? 0, refused);
    assert.equal((await request('GET', '/grader/v1/seal')).body.unrecordedConnections ?? 0, refused);
    for (const entry of connectionEntries(page)) {
      assert.equal(entry.resourceId, null);
      assert.equal(entry.principal, null);
    }
    for (const [client, socket] of open) { assert.ok(socket.destroyed); client.destroy(); }
  }
});

test('drop mode admits connections and evicts older entries by the HTTP rule', async t => {
  const { grader, sealed } = fixture({ limit: 3, maxBytes: 1, whenFull: 'drop' });
  grader.log.mark({ operation: 'earlier evidence' });
  for (let i = 0; i < 4; i++) {
    const [client, socket] = duplexPair();
    t.after(() => { client.destroy(); socket.destroy(); });
    const record = grader.recordConnection(socket, 'kafka', 'kafka');
    assert.equal(typeof record, 'function');
    record(null, 'client-' + i, true);
    const closed = once(socket, 'close');
    socket.destroy();
    await closed;
  }
  const page = await sealed();
  assert.equal(page.dropped, 3);
  assert.equal(grader.log.summary().unrecordedConnections, 0);
  assert.deepEqual(connectionEntries(page).map(({ principal, accepted }) => [principal, accepted]), [['client-2', true], ['client-3', true]]);
});
