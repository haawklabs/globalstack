import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { connect as tlsConnect } from 'node:tls';
import { createEventHubsRouter } from '../../azure-data-plane/src/event-hubs-router.mjs';
import { createIotHubMqttServer, generateLocalCertificate } from '../../azure-data-plane/src/iot-hub-mqtt.mjs';
import { IotHubRouter, createIotHubRouterServer, createSasToken } from '../../azure-data-plane/src/iot-hub-router.mjs';

const hubHost = 'mqtt-hub.azure-devices.net';
const apiVersion = '2021-04-12';

function remainingLength(length) {
  const bytes = [];
  do {
    let byte = length % 128;
    length = Math.floor(length / 128);
    if (length > 0) byte |= 0x80;
    bytes.push(byte);
  } while (length > 0);
  return Buffer.from(bytes);
}

const str = text => {
  const bytes = Buffer.from(text);
  return Buffer.concat([Buffer.from([bytes.length >> 8, bytes.length & 0xff]), bytes]);
};
const u16 = value => Buffer.from([value >> 8, value & 0xff]);
const frame = (header, body) => Buffer.concat([Buffer.from([header]), remainingLength(body.length), body]);

// Minimal MQTT 3.1.1 client over raw TLS, optionally wrapped in WebSocket frames.
class TestMqttClient {
  constructor(socket, { websocket = false } = {}) {
    this.socket = socket;
    this.websocket = websocket;
    this.buffer = Buffer.alloc(0);
    this.wsBuffer = Buffer.alloc(0);
    this.packets = [];
    this.waiters = [];
    this.nextId = 1;
    this.closed = new Promise(resolve => socket.once('close', resolve));
    socket.on('error', () => {});
    socket.on('data', chunk => (websocket ? this.onWebSocketData(chunk) : this.onData(chunk)));
  }

  static async open(port, ca, { websocket = false } = {}) {
    const socket = tlsConnect({ host: '127.0.0.1', port, ca, servername: hubHost });
    await once(socket, 'secureConnect');
    if (websocket) {
      const key = randomBytes(16).toString('base64');
      socket.write(`GET /$iothub/websocket?iothub-no-client-cert=true HTTP/1.1\r\nhost: ${hubHost}\r\nupgrade: websocket\r\nconnection: Upgrade\r\n`
        + `sec-websocket-key: ${key}\r\nsec-websocket-version: 13\r\nsec-websocket-protocol: mqtt\r\n\r\n`);
      let head = Buffer.alloc(0);
      while (!head.includes('\r\n\r\n')) head = Buffer.concat([head, (await once(socket, 'data'))[0]]);
      const text = head.toString('latin1');
      assert.match(text, /^HTTP\/1.1 101/);
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      assert.match(text, new RegExp(`sec-websocket-accept: ${accept.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`, 'i'));
      const client = new TestMqttClient(socket, { websocket: true });
      const rest = head.subarray(head.indexOf('\r\n\r\n') + 4);
      if (rest.length) client.onWebSocketData(rest);
      return client;
    }
    return new TestMqttClient(socket);
  }

  write(data) {
    if (!this.websocket) return this.socket.write(data);
    const mask = randomBytes(4);
    const payload = Buffer.from(data);
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    const header = payload.length < 126 ? Buffer.from([0x82, 0x80 | payload.length]) : Buffer.from([0x82, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
    return this.socket.write(Buffer.concat([header, mask, payload]));
  }

  onWebSocketData(chunk) {
    this.wsBuffer = Buffer.concat([this.wsBuffer, chunk]);
    while (this.wsBuffer.length >= 2) {
      let length = this.wsBuffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) { length = this.wsBuffer.readUInt16BE(2); offset = 4; }
      if (this.wsBuffer.length < offset + length) return;
      const opcode = this.wsBuffer[0] & 0x0f;
      const payload = this.wsBuffer.subarray(offset, offset + length);
      this.wsBuffer = this.wsBuffer.subarray(offset + length);
      if (opcode === 0x2) this.onData(payload);
    }
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      let length = 0, multiplier = 1, index = 1, byte;
      do { byte = this.buffer[index++]; length += (byte & 0x7f) * multiplier; multiplier *= 128; } while (byte & 0x80);
      if (this.buffer.length < index + length) return;
      const header = this.buffer[0];
      const body = Buffer.from(this.buffer.subarray(index, index + length));
      this.buffer = this.buffer.subarray(index + length);
      const parsed = { type: header >> 4, flags: header & 0x0f, body };
      if (parsed.type === 3) {
        const topicLength = body.readUInt16BE(0);
        parsed.topic = body.subarray(2, 2 + topicLength).toString();
        parsed.qos = (parsed.flags >> 1) & 3;
        let offset = 2 + topicLength;
        if (parsed.qos) { parsed.packetId = body.readUInt16BE(offset); offset += 2; }
        parsed.payload = body.subarray(offset);
      }
      this.packets.push(parsed);
      for (const waiter of [...this.waiters]) waiter.check();
    }
  }

  next(predicate, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      const waiter = {
        check: () => {
          const index = this.packets.findIndex(predicate);
          if (index < 0) return;
          const [found] = this.packets.splice(index, 1);
          clearTimeout(timer);
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          resolve(found);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error('Timed out waiting for an MQTT packet.'));
      }, timeoutMs);
      this.waiters.push(waiter);
      waiter.check();
    });
  }

  async connect({ clientId, username, password, keepAlive = 60, level = 4 }) {
    let flags = 0x02;
    if (username !== undefined) flags |= 0x80;
    if (password !== undefined) flags |= 0x40;
    const body = Buffer.concat([str('MQTT'), Buffer.from([level, flags]), u16(keepAlive), str(clientId),
      ...(username !== undefined ? [str(username)] : []), ...(password !== undefined ? [str(password)] : [])]);
    this.write(frame(0x10, body));
    const connack = await this.next(packet => packet.type === 2);
    return connack.body[1];
  }

  publish(topic, payload, qos = 0) {
    const id = qos ? this.nextId++ : null;
    this.write(frame(0x30 | (qos << 1), Buffer.concat([str(topic), ...(qos ? [u16(id)] : []), Buffer.from(payload)])));
    return qos ? this.next(packet => packet.type === 4 && packet.body.readUInt16BE(0) === id) : null;
  }

  async subscribe(filters, qos = 1) {
    const id = this.nextId++;
    this.write(frame(0x82, Buffer.concat([u16(id), ...filters.flatMap(filter => [str(filter), Buffer.from([qos])])])));
    const suback = await this.next(packet => packet.type === 9 && packet.body.readUInt16BE(0) === id);
    return [...suback.body.subarray(2)];
  }

  puback(packetId) {
    this.write(frame(0x40, u16(packetId)));
  }

  message(prefix, timeoutMs) {
    return this.next(packet => packet.type === 3 && packet.topic.startsWith(prefix), timeoutMs);
  }

  end() {
    this.write(Buffer.from([0xe0, 0]));
    this.socket.end();
  }
}

let directory, tls, router, mqttServer, httpServer, eventHubsRouter;

function serviceRequest(method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const req = request({ hostname: '127.0.0.1', port: httpServer.address().port, method, path, headers: {
      host: hubHost, authorization: 'SharedAccessSignature sr=local', 'content-type': 'application/json',
      ...(payload ? { 'content-length': payload.length } : {}), ...headers,
    } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let parsed = text;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* raw text body */ }
        resolve({ status: res.statusCode, headers: res.headers, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function createDevice(deviceId) {
  const response = await serviceRequest('PUT', `/devices/${deviceId}?api-version=${apiVersion}`, { status: 'enabled' });
  assert.equal(response.status, 200);
  return response.body.authentication.symmetricKey.primaryKey;
}

async function connectDevice(deviceId, { websocket = false } = {}) {
  const key = await createDevice(deviceId);
  const client = await TestMqttClient.open(mqttServer.address().port, tls.cert, { websocket });
  const code = await client.connect({ clientId: deviceId, username: `${hubHost}/${deviceId}/?api-version=${apiVersion}`,
    password: createSasToken({ resourceUri: `${hubHost}/devices/${deviceId}`, key }) });
  assert.equal(code, 0);
  return client;
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'iothub-mqtt-test-'));
  tls = await generateLocalCertificate({ directory });
  eventHubsRouter = createEventHubsRouter();
  eventHubsRouter.registerNamespace({ namespaceName: 'fleet-ns' });
  eventHubsRouter.registerEventHub({ namespaceName: 'fleet-ns', eventHubName: 'alarms', partitionCount: 1 });
  router = new IotHubRouter({ eventHubsRouter });
  router.registerHub({ hubName: 'mqtt-hub', hostName: hubHost, properties: {
    cloudToDevice: { maxDeliveryCount: 2, defaultTtlAsIso8601: 'PT1H' },
    routing: {
      endpoints: { eventHubs: [{ name: 'alarms', connectionString: 'Endpoint=sb://fleet-ns.servicebus.windows.net/;SharedAccessKeyName=s;SharedAccessKey=a2V5;EntityPath=alarms' }] },
      routes: [{ name: 'alarm-route', source: 'DeviceMessages', condition: "severity = 'high' AND $body.pressure > 100", endpointNames: ['alarms'], isEnabled: true }],
      fallbackRoute: { name: '$fallback', source: 'DeviceMessages', condition: 'true', endpointNames: ['events'], isEnabled: true },
    },
  } });
  mqttServer = createIotHubMqttServer({ router, tls, connectTimeoutMs: 2000 });
  await new Promise(resolve => mqttServer.listen(0, '127.0.0.1', resolve));
  httpServer = createIotHubRouterServer(router);
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
});

after(async () => {
  router.unregisterHub('mqtt-hub');
  await new Promise(resolve => mqttServer.close(resolve));
  await new Promise(resolve => httpServer.close(resolve));
  await rm(directory, { recursive: true, force: true });
});

test('MQTT CONNECT validates IoT Hub usernames and device SAS tokens', async () => {
  const key = await createDevice('auth-device');
  const resourceUri = `${hubHost}/devices/auth-device`;
  const username = `${hubHost}/auth-device/?api-version=${apiVersion}&DeviceClientType=test`;
  const attempt = async options => {
    const client = await TestMqttClient.open(mqttServer.address().port, tls.cert);
    const code = await client.connect({ clientId: 'auth-device', username, ...options });
    if (code !== 0) await client.closed;
    return { client, code };
  };
  const wrongKey = randomBytes(32).toString('base64');
  assert.equal((await attempt({ password: createSasToken({ resourceUri, key: wrongKey }) })).code, 5, 'bad signature');
  assert.equal((await attempt({ password: createSasToken({ resourceUri, key, expiresOn: Math.floor(Date.now() / 1000) - 10 }) })).code, 5, 'expired token');
  assert.equal((await attempt({ password: createSasToken({ resourceUri: `${hubHost}/devices/other`, key }) })).code, 5, 'token for another device');
  assert.equal((await attempt({ password: 'not-a-token' })).code, 5, 'malformed token');
  assert.equal((await attempt({ password: undefined })).code, 4, 'missing password');
  assert.equal((await attempt({ clientId: 'someone-else', password: createSasToken({ resourceUri, key }) })).code, 2, 'client id mismatch');
  assert.equal((await attempt({ level: 3, password: createSasToken({ resourceUri, key }) })).code, 1, 'MQTT 3.1 protocol level');

  const { client, code } = await attempt({ password: createSasToken({ resourceUri, key }) });
  assert.equal(code, 0);
  client.write(Buffer.from([0xc0, 0]));
  await client.next(packet => packet.type === 13);
  const twin = await serviceRequest('GET', `/twins/auth-device?api-version=${apiVersion}`);
  assert.equal(twin.body.connectionState, 'Connected');
  client.end();
  await client.closed;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await serviceRequest('GET', `/twins/auth-device?api-version=${apiVersion}`)).body.connectionState, 'Disconnected');

  const disabledKey = await createDevice('disabled-device');
  await serviceRequest('PUT', `/devices/disabled-device?api-version=${apiVersion}`, { status: 'disabled' });
  const disabled = await TestMqttClient.open(mqttServer.address().port, tls.cert);
  assert.equal(await disabled.connect({ clientId: 'disabled-device', username: `${hubHost}/disabled-device/?api-version=${apiVersion}`,
    password: createSasToken({ resourceUri: `${hubHost}/devices/disabled-device`, key: disabledKey }) }), 5);
});

test('MQTT telemetry with property bags reaches route endpoints and the built-in endpoint', async () => {
  const client = await connectDevice('telemetry-device');
  const bag = `severity=high&%24.ct=application%2Fjson&%24.ce=utf-8&%24.mid=alarm-1&line=a%20b`;
  const ack = await client.publish(`devices/telemetry-device/messages/events/${bag}`, JSON.stringify({ pressure: 140 }), 1);
  assert.equal(ack.type, 4);
  client.publish('devices/telemetry-device/messages/events/severity=low', 'plain text', 0);
  await client.publish('devices/telemetry-device/messages/events/', JSON.stringify({ pressure: 150 }), 1);

  const telemetry = router.listTelemetry('mqtt-hub').filter(item => item.deviceId === 'telemetry-device');
  assert.equal(telemetry.length, 3);
  assert.deepEqual(telemetry[0].properties, { severity: 'high', line: 'a b' });
  assert.equal(telemetry[0].messageId, 'alarm-1');
  assert.equal(telemetry[0].contentType, 'application/json');
  assert.deepEqual(telemetry[0].body, { pressure: 140 });

  const alarms = [...eventHubsRouter.getEventHub('fleet-ns', 'alarms').eventHub.partitions.values()].flat();
  assert.equal(alarms.length, 1);
  assert.deepEqual(alarms[0].body, { pressure: 140 });
  assert.equal(alarms[0].properties.severity, 'high');
  assert.equal(alarms[0].systemProperties['iothub-connection-device-id'], 'telemetry-device');
  const builtIn = router.listBuiltInEvents('mqtt-hub').filter(event => event.systemProperties['iothub-connection-device-id'] === 'telemetry-device');
  assert.deepEqual(builtIn.map(event => event.body), ['plain text', JSON.stringify({ pressure: 150 })]);

  client.publish('devices/another-device/messages/events/', 'spoofed', 0);
  await client.closed;
  assert.equal(router.listTelemetry('mqtt-hub').filter(item => item.deviceId === 'another-device').length, 0);
});

test('twin GET, reported patch and desired property notifications over MQTT', async () => {
  const client = await connectDevice('twin-device');
  assert.deepEqual(await client.subscribe(['$iothub/twin/res/#', '$iothub/twin/PATCH/properties/desired/#'], 0), [0, 0]);
  await serviceRequest('PATCH', `/twins/twin-device?api-version=${apiVersion}`, { properties: { desired: { interval: 10 } } });
  assert.deepEqual(JSON.parse((await client.message('$iothub/twin/PATCH/properties/desired/')).payload), { interval: 10, $version: 2 });

  client.publish('$iothub/twin/GET/?$rid=1', '');
  const get = await client.message('$iothub/twin/res/200/');
  assert.equal(get.topic, '$iothub/twin/res/200/?$rid=1');
  const document = JSON.parse(get.payload);
  assert.equal(document.desired.interval, 10);
  assert.equal(typeof document.desired.$version, 'number');
  assert.equal(document.reported.$version, 1);
  assert.equal(document.desired.$metadata, undefined);

  client.publish('$iothub/twin/PATCH/properties/reported/?$rid=2', JSON.stringify({ firmware: '1.2.0', battery: 80 }));
  const patched = await client.message('$iothub/twin/res/204/');
  assert.equal(patched.topic, '$iothub/twin/res/204/?$rid=2&$version=2');
  client.publish('$iothub/twin/PATCH/properties/reported/?$rid=3', '{not json');
  assert.equal((await client.message('$iothub/twin/res/400/')).topic, '$iothub/twin/res/400/?$rid=3');
  client.publish('$iothub/twin/PATCH/properties/reported/?$rid=4', `{"deep":${'['.repeat(200)}${']'.repeat(200)}}`);
  assert.equal((await client.message('$iothub/twin/res/400/')).topic, '$iothub/twin/res/400/?$rid=4');

  const twin = await serviceRequest('GET', `/twins/twin-device?api-version=${apiVersion}`);
  assert.equal(twin.body.properties.reported.firmware, '1.2.0');
  assert.equal(twin.body.properties.reported.$version, 2);

  const update = await serviceRequest('PATCH', `/twins/twin-device?api-version=${apiVersion}`, { properties: { desired: { interval: 30, mode: null } } });
  const notification = await client.message('$iothub/twin/PATCH/properties/desired/');
  const patch = JSON.parse(notification.payload);
  assert.equal(notification.topic, `$iothub/twin/PATCH/properties/desired/?$version=${update.body.properties.desired.$version}`);
  assert.deepEqual(patch, { interval: 30, mode: null, $version: update.body.properties.desired.$version });
  client.end();
});

test('direct methods round trip, time out with 504 and report offline devices with 404', { timeout: 15000 }, async () => {
  const client = await connectDevice('method-device');
  const offline = await serviceRequest('POST', `/twins/method-device/methods?api-version=${apiVersion}`, { methodName: 'reboot', responseTimeoutInSeconds: 5 });
  assert.equal(offline.status, 404, 'a connected device that has not subscribed to methods is not reachable');
  assert.equal(JSON.parse(offline.body.Message).errorCode, 404103);

  assert.deepEqual(await client.subscribe(['$iothub/methods/POST/#'], 0), [0]);
  const pending = serviceRequest('POST', `/twins/method-device/methods?api-version=${apiVersion}`,
    { methodName: 'reboot', payload: { delay: 3 }, responseTimeoutInSeconds: 10 });
  const call = await client.message('$iothub/methods/POST/reboot/');
  assert.deepEqual(JSON.parse(call.payload), { delay: 3 });
  const rid = new URLSearchParams(call.topic.split('?')[1]).get('$rid');
  client.publish(`$iothub/methods/res/202/?$rid=${rid}`, JSON.stringify({ accepted: true }));
  const result = await pending;
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { status: 202, payload: { accepted: true } });

  const started = Date.now();
  const timeout = serviceRequest('POST', `/twins/method-device/methods?api-version=${apiVersion}`, { methodName: 'slow', responseTimeoutInSeconds: 5 });
  await client.message('$iothub/methods/POST/slow/');
  const timedOut = await timeout;
  assert.equal(timedOut.status, 504);
  assert.equal(JSON.parse(timedOut.body.Message).errorCode, 504101);
  assert.ok(Date.now() - started >= 4900);

  const invalid = await serviceRequest('POST', `/twins/method-device/methods?api-version=${apiVersion}`, { methodName: 'x', responseTimeoutInSeconds: 1 });
  assert.equal(invalid.status, 400);
  client.end();
  await client.closed;
  await createDevice('never-connected');
  const never = await serviceRequest('POST', `/twins/never-connected/methods?api-version=${apiVersion}`, { methodName: 'reboot' });
  assert.equal(never.status, 404);
  assert.equal(JSON.parse(never.body.Message).errorCode, 404103);
});

test('cloud-to-device messages queue per device, deliver over MQTT and produce feedback', async () => {
  await createDevice('c2d-device');
  const sent = await serviceRequest('POST', `/devices/c2d-device/messages/devicebound?api-version=${apiVersion}`, Buffer.from('open-valve'), {
    'content-type': 'text/plain', 'iothub-messageid': 'c2d-1', 'iothub-ack': 'full', 'iothub-app-priority': 'high', 'iothub-correlationid': 'corr-1',
  });
  assert.equal(sent.status, 204);
  assert.equal(sent.headers['iothub-messageid'], 'c2d-1');
  assert.equal((await serviceRequest('GET', `/devices/c2d-device?api-version=${apiVersion}`)).body.cloudToDeviceMessageCount, 1);

  const client = await connectDevice('c2d-device');
  assert.deepEqual(await client.subscribe(['devices/c2d-device/messages/devicebound/#'], 1), [1]);
  const delivered = await client.message('devices/c2d-device/messages/devicebound/');
  assert.equal(delivered.qos, 1);
  assert.equal(delivered.payload.toString(), 'open-valve');
  const bag = new URLSearchParams(delivered.topic.slice('devices/c2d-device/messages/devicebound/'.length));
  assert.equal(bag.get('$.mid'), 'c2d-1');
  assert.equal(bag.get('$.to'), '/devices/c2d-device/messages/deviceBound');
  assert.equal(bag.get('$.cid'), 'corr-1');
  assert.equal(bag.get('priority'), 'high');
  assert.equal(bag.get('iothub-ack'), 'full');
  client.puback(delivered.packetId);

  await serviceRequest('POST', `/devices/c2d-device/messages/devicebound?api-version=${apiVersion}`, Buffer.from('live'), { 'iothub-messageid': 'c2d-2', 'iothub-ack': 'positive' });
  const live = await client.message('devices/c2d-device/messages/devicebound/');
  assert.equal(live.payload.toString(), 'live');
  client.puback(live.packetId);
  await new Promise(resolve => setTimeout(resolve, 50));

  const feedback = await serviceRequest('GET', `/messages/serviceBound/feedback?api-version=${apiVersion}`);
  assert.equal(feedback.status, 200);
  assert.deepEqual(feedback.body.map(item => [item.originalMessageId, item.statusCode]), [['c2d-1', 'Success'], ['c2d-2', 'Success']]);
  const lockToken = feedback.headers.etag.replaceAll('"', '');
  assert.equal((await serviceRequest('DELETE', `/messages/serviceBound/feedback/${lockToken}?api-version=${apiVersion}`)).status, 204);
  assert.equal((await serviceRequest('GET', `/messages/serviceBound/feedback?api-version=${apiVersion}`)).status, 204);

  // An unacknowledged QoS 1 delivery returns to the queue when the connection drops and is redelivered.
  await serviceRequest('POST', `/devices/c2d-device/messages/devicebound?api-version=${apiVersion}`, Buffer.from('retry'), { 'iothub-messageid': 'c2d-3', 'iothub-ack': 'negative' });
  await client.message('devices/c2d-device/messages/devicebound/');
  client.socket.destroy();
  await client.closed;
  const again = await TestMqttClient.open(mqttServer.address().port, tls.cert);
  const key = (await serviceRequest('GET', `/devices/c2d-device?api-version=${apiVersion}`)).body.authentication.symmetricKey.primaryKey;
  assert.equal(await again.connect({ clientId: 'c2d-device', username: `${hubHost}/c2d-device/?api-version=${apiVersion}`,
    password: createSasToken({ resourceUri: `${hubHost}/devices/c2d-device`, key }) }), 0);
  await again.subscribe(['devices/c2d-device/messages/devicebound/#'], 1);
  const redelivered = await again.message('devices/c2d-device/messages/devicebound/');
  assert.equal(redelivered.payload.toString(), 'retry');
  again.socket.destroy();
  await again.closed;
  await new Promise(resolve => setTimeout(resolve, 20));
  // maxDeliveryCount is 2, so the second unacknowledged delivery dead-letters the message.
  assert.deepEqual(router.listFeedback('mqtt-hub').filter(item => item.originalMessageId === 'c2d-3').map(item => item.statusCode), ['DeliveryCountExceeded']);
});

test('cloud-to-device HTTP device receive supports complete, reject, abandon and purge', async () => {
  await createDevice('http-device');
  const send = (id, ack = 'full') => serviceRequest('POST', `/devices/http-device/messages/devicebound?api-version=${apiVersion}`, Buffer.from(id), { 'iothub-messageid': id, 'iothub-ack': ack });
  await send('h-1');
  await send('h-2');
  const receive = () => serviceRequest('GET', `/devices/http-device/messages/deviceBound?api-version=${apiVersion}`);
  const first = await receive();
  assert.equal(first.status, 200);
  assert.equal(first.headers['iothub-messageid'], 'h-1');
  assert.equal(first.headers['iothub-deliverycount'], '1');
  const token = first.headers.etag.replaceAll('"', '');
  assert.equal((await serviceRequest('POST', `/devices/http-device/messages/deviceBound/${token}/abandon?api-version=${apiVersion}`)).status, 204);
  const retried = await receive();
  assert.equal(retried.headers['iothub-messageid'], 'h-1');
  assert.equal(retried.headers['iothub-deliverycount'], '2');
  assert.equal((await serviceRequest('DELETE', `/devices/http-device/messages/deviceBound/${retried.headers.etag.replaceAll('"', '')}?api-version=${apiVersion}`)).status, 204);
  const second = await receive();
  assert.equal((await serviceRequest('DELETE', `/devices/http-device/messages/deviceBound/${second.headers.etag.replaceAll('"', '')}?reject&api-version=${apiVersion}`)).status, 204);
  assert.equal((await serviceRequest('DELETE', `/devices/http-device/messages/deviceBound/stale?api-version=${apiVersion}`)).status, 412);
  assert.equal((await receive()).status, 204);
  const outcomes = router.listFeedback('mqtt-hub').filter(item => item.deviceId === 'http-device').map(item => [item.originalMessageId, item.statusCode]);
  assert.deepEqual(outcomes, [['h-1', 'Success'], ['h-2', 'Rejected']]);

  await send('p-1');
  await send('p-2', 'none');
  const purge = await serviceRequest('DELETE', `/devices/http-device/commands?api-version=${apiVersion}`);
  assert.deepEqual(purge.body, { totalMessagesPurged: 2, deviceId: 'http-device', moduleId: null });
  for (let i = 0; i < 50; i++) await send(`q-${i}`, 'none');
  const overflow = await send('q-50', 'none');
  assert.equal(overflow.status, 403);
  assert.equal(overflow.body.ExceptionType, 'DeviceMaximumQueueDepthExceeded');
});

test('MQTT over WebSockets shares the TLS listener and rejects foreign subscriptions', async () => {
  const client = await connectDevice('ws-device', { websocket: true });
  assert.deepEqual(await client.subscribe(['devices/other-device/messages/devicebound/#', '$iothub/methods/POST/#'], 1), [0x80, 1]);
  await client.publish('devices/ws-device/messages/events/source=ws', 'over-websocket', 1);
  assert.equal(router.listTelemetry('mqtt-hub').find(item => item.deviceId === 'ws-device').properties.source, 'ws');
  client.end();
});
