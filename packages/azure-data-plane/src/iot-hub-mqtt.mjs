import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer as createTlsServer } from 'node:tls';
import { promisify } from 'node:util';
import { createHostAllowlist, createOriginAllowlist } from '../../core/src/host-allowlist.mjs';
import { parseBoundedJson } from '../../core/src/json-limits.mjs';

const exec = promisify(execFile);
const maxPacketBytes = 256 * 1024 + 4096;
const maxKeepAliveSeconds = 1177;
const websocketGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const systemBagKeys = {
  '$.mid': 'messageId',
  '$.cid': 'correlationId',
  '$.uid': 'userId',
  '$.ct': 'contentType',
  '$.ce': 'contentEncoding',
  '$.to': 'to',
  '$.schema': 'dataSchema',
  '$.subject': 'subject',
};

function encodeLength(length) {
  const bytes = [];
  do {
    let byte = length % 128;
    length = Math.floor(length / 128);
    if (length > 0) byte |= 0x80;
    bytes.push(byte);
  } while (length > 0);
  return Buffer.from(bytes);
}

function packet(header, body = Buffer.alloc(0)) {
  return Buffer.concat([Buffer.from([header]), encodeLength(body.length), body]);
}

function utf8(text) {
  const bytes = Buffer.from(text, 'utf8');
  const length = Buffer.alloc(2);
  length.writeUInt16BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

class Reader {
  constructor(buffer) { this.buffer = buffer; this.offset = 0; }
  byte() {
    if (this.offset >= this.buffer.length) throw new Error('Truncated MQTT packet.');
    return this.buffer[this.offset++];
  }
  uint16() {
    if (this.offset + 2 > this.buffer.length) throw new Error('Truncated MQTT packet.');
    const value = this.buffer.readUInt16BE(this.offset);
    this.offset += 2;
    return value;
  }
  binary() {
    const length = this.uint16();
    if (this.offset + length > this.buffer.length) throw new Error('Truncated MQTT packet.');
    const value = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }
  string() { return this.binary().toString('utf8'); }
  rest() { return this.buffer.subarray(this.offset); }
  done() { return this.offset >= this.buffer.length; }
}

export function topicMatches(filter, topic) {
  const f = filter.split('/');
  const t = topic.split('/');
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

function decodeComponent(value) {
  try {
    return decodeURIComponent(value.replaceAll('+', '%20'));
  } catch {
    return value;
  }
}

export function parsePropertyBag(text) {
  const properties = {};
  const systemProperties = {};
  for (const pair of String(text ?? '').split('&')) {
    if (!pair) continue;
    const index = pair.indexOf('=');
    const key = decodeComponent(index >= 0 ? pair.slice(0, index) : pair);
    const value = index >= 0 ? decodeComponent(pair.slice(index + 1)) : '';
    if (systemBagKeys[key]) systemProperties[systemBagKeys[key]] = value;
    else if (!key.startsWith('$.')) properties[key] = value;
  }
  return { properties, systemProperties };
}

function encodeBag(entries) {
  return entries.filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`).join('&');
}

function requestId(topic) {
  const query = topic.includes('?') ? topic.slice(topic.indexOf('?') + 1) : '';
  return new URLSearchParams(query).get('$rid');
}

// One device connection speaking the MQTT 3.1.1 subset IoT Hub supports.
export class IotHubMqttSession {
  constructor({ router, transport, connectTimeoutMs = 10_000, record }) {
    this.router = router;
    this.transport = transport;
    this.record = record;
    this.buffer = Buffer.alloc(0);
    this.connected = false;
    this.closed = false;
    this.graceful = false;
    this.subscriptions = new Map();
    this.inflight = new Map();
    this.nextPacketId = 0;
    this.timer = setTimeout(() => this.close(), connectTimeoutMs);
  }

  feed(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.buffer.length >= 2 && !this.closed) {
      let length = 0;
      let multiplier = 1;
      let index = 1;
      let complete = false;
      while (index < this.buffer.length && index <= 4) {
        const byte = this.buffer[index++];
        length += (byte & 0x7f) * multiplier;
        multiplier *= 128;
        if ((byte & 0x80) === 0) { complete = true; break; }
      }
      if (!complete) {
        if (index > 4) return this.close();
        return;
      }
      if (length > maxPacketBytes) return this.close();
      if (this.buffer.length < index + length) return;
      const header = this.buffer[0];
      const body = this.buffer.subarray(index, index + length);
      this.buffer = this.buffer.subarray(index + length);
      try {
        this.handle(header >> 4, header & 0x0f, body);
      } catch {
        this.close();
      }
    }
  }

  armKeepAlive() {
    clearTimeout(this.timer);
    if (this.keepAliveMs) this.timer = setTimeout(() => this.close(), this.keepAliveMs);
  }

  handle(type, flags, body) {
    if (!this.connected && type !== 1) return this.close();
    this.armKeepAlive();
    switch (type) {
      case 1: return this.onConnect(body);
      case 3: return this.onPublish(flags, body);
      case 4: return this.onPubAck(body);
      case 8: return flags === 2 ? this.onSubscribe(body) : this.close();
      case 10: return flags === 2 ? this.onUnsubscribe(body) : this.close();
      case 12: return this.transport.write(packet(0xd0));
      case 14:
        this.graceful = true;
        return this.close();
      default:
        return this.close();
    }
  }

  onConnect(body) {
    if (this.connected) return this.close();
    const reader = new Reader(body);
    const protocol = reader.string();
    const level = reader.byte();
    const flags = reader.byte();
    const keepAlive = reader.uint16();
    const clientId = reader.string();
    let will = null;
    if (flags & 0x04) will = { topic: reader.string(), payload: Buffer.from(reader.binary()) };
    const username = flags & 0x80 ? reader.string() : undefined;
    // The MQTT password field carries the device SAS token.
    const sasToken = flags & 0x40 ? reader.binary().toString('utf8') : undefined;
    if (flags & 0x01) return this.close();
    if (protocol !== 'MQTT' || level !== 4) return this.refuse(1);
    const auth = this.router.authenticateDevice({ clientId, username, sasToken }, this.record);
    if (auth.returnCode) return this.refuse(auth.returnCode);
    this.record?.(null, null, true);
    this.connected = true;
    this.hub = auth.hub;
    this.deviceId = auth.deviceId;
    this.will = will;
    // IoT Hub replaces a zero or oversized keep-alive with its own maximum.
    const seconds = keepAlive === 0 || keepAlive > maxKeepAliveSeconds ? maxKeepAliveSeconds : keepAlive;
    this.keepAliveMs = Math.ceil(seconds * 1500);
    this.armKeepAlive();
    this.transport.write(packet(0x20, Buffer.from([0, 0])));
    this.router.attachSession(this.hub, this.deviceId, this);
  }

  refuse(code) {
    this.transport.write(packet(0x20, Buffer.from([0, code])));
    this.close();
  }

  onPublish(flags, body) {
    const qos = (flags >> 1) & 0x03;
    if (qos > 1) return this.close();
    const reader = new Reader(body);
    const topic = reader.string();
    const packetId = qos ? reader.uint16() : null;
    const payload = Buffer.from(reader.rest());
    const ack = () => { if (qos) this.transport.write(packet(0x40, Buffer.from([packetId >> 8, packetId & 0xff]))); };
    const eventsTopic = `devices/${this.deviceId}/messages/events`;
    if (topic === eventsTopic || topic.startsWith(`${eventsTopic}/`)) {
      this.ingest(topic.slice(eventsTopic.length + 1), payload, (flags & 0x01) === 1);
      return ack();
    }
    if (topic.startsWith('$iothub/twin/GET/')) {
      const rid = requestId(topic);
      const twin = this.router.twinDocument(this.hub, this.deviceId);
      ack();
      return this.respondTwin(twin ? 200 : 404, rid, twin ?? {});
    }
    if (topic.startsWith('$iothub/twin/PATCH/properties/reported/')) {
      const rid = requestId(topic);
      ack();
      let patch;
      try {
        patch = parseBoundedJson(payload.toString('utf8'));
      } catch {
        return this.respondTwin(400, rid, { message: 'Reported properties patch must be JSON.' });
      }
      try {
        const version = this.router.patchReported(this.hub, this.deviceId, patch);
        return this.respondTwin(204, rid, null, version);
      } catch (cause) {
        return this.respondTwin(cause.code === 'DeviceNotFound' ? 404 : 400, rid, { message: cause.publicMessage ?? 'Invalid patch.' });
      }
    }
    const methodResponse = /^\$iothub\/methods\/res\/(\d+)\/\?/.exec(topic);
    if (methodResponse) {
      ack();
      this.router.resolveMethodResponse(this.hub, this.deviceId, requestId(topic), Number(methodResponse[1]), payload);
      return;
    }
    return this.close();
  }

  ingest(bag, payload, retain) {
    if (payload.length > 256 * 1024) return this.close();
    const { properties, systemProperties } = parsePropertyBag(bag);
    if (retain) properties['mqtt-retain'] = 'true';
    this.router.ingestDeviceMessage(this.hub, this.deviceId, { body: payload, properties, systemProperties });
  }

  respondTwin(status, rid, body, version) {
    const query = encodeBag([['$rid', rid], ['$version', version]]).replaceAll('%24', '$');
    this.send(`$iothub/twin/res/${status}/?${query}`, body === null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)));
  }

  allowedFilter(filter) {
    return [
      `devices/${this.deviceId}/messages/devicebound/#`,
      '$iothub/twin/res/#',
      '$iothub/twin/PATCH/properties/desired/#',
      '$iothub/twin/#',
      '$iothub/methods/POST/#',
      '$iothub/methods/#',
    ].includes(filter);
  }

  onSubscribe(body) {
    const reader = new Reader(body);
    const packetId = reader.uint16();
    const granted = [];
    while (!reader.done()) {
      const filter = reader.string();
      const qos = reader.byte() & 0x03;
      if (this.allowedFilter(filter)) {
        const grant = Math.min(qos, 1);
        this.subscriptions.set(filter, grant);
        granted.push(grant);
      } else {
        granted.push(0x80);
      }
    }
    if (!granted.length) return this.close();
    this.transport.write(packet(0x90, Buffer.from([packetId >> 8, packetId & 0xff, ...granted])));
    this.router.sessionSubscribed(this.hub, this.deviceId);
  }

  onUnsubscribe(body) {
    const reader = new Reader(body);
    const packetId = reader.uint16();
    while (!reader.done()) this.subscriptions.delete(reader.string());
    this.transport.write(packet(0xb0, Buffer.from([packetId >> 8, packetId & 0xff])));
  }

  onPubAck(body) {
    const packetId = new Reader(body).uint16();
    const resolve = this.inflight.get(packetId);
    this.inflight.delete(packetId);
    resolve?.(true);
  }

  grantedQos(topic) {
    let best = -1;
    for (const [filter, qos] of this.subscriptions) {
      if (topicMatches(filter, topic)) best = Math.max(best, qos);
    }
    return best;
  }

  send(topic, payload, minimumQos = 0) {
    const qos = this.grantedQos(topic);
    if (qos < minimumQos || this.closed) return null;
    const parts = [utf8(topic)];
    let packetId = null;
    if (qos === 1) {
      do { this.nextPacketId = (this.nextPacketId % 0xffff) + 1; } while (this.inflight.has(this.nextPacketId));
      packetId = this.nextPacketId;
      parts.push(Buffer.from([packetId >> 8, packetId & 0xff]));
    }
    parts.push(payload);
    this.transport.write(packet(0x30 | (qos << 1), Buffer.concat(parts)));
    return { qos, packetId };
  }

  canReceiveC2D() {
    return this.connected && !this.closed && this.grantedQos(`devices/${this.deviceId}/messages/devicebound/x`) >= 0;
  }

  canReceiveMethods() {
    return this.connected && !this.closed && this.grantedQos('$iothub/methods/POST/x/?$rid=1') >= 0;
  }

  deliverC2D(message) {
    const bag = encodeBag([
      ['$.mid', message.messageId],
      ['$.to', message.to],
      ['$.cid', message.correlationId],
      ['$.uid', message.userId],
      ['$.ct', message.contentType],
      ['$.ce', message.contentEncoding],
      ['iothub-ack', message.ack],
      ...Object.entries(message.properties),
    ]);
    const sent = this.send(`devices/${this.deviceId}/messages/devicebound/${bag}`, message.body);
    if (!sent) return false;
    if (sent.qos === 0) return true;
    return new Promise(resolve => this.inflight.set(sent.packetId, resolve));
  }

  deliverMethod(methodName, rid, payload) {
    this.send(`$iothub/methods/POST/${methodName}/?$rid=${rid}`, payload);
  }

  deliverDesired(patch) {
    this.send(`$iothub/twin/PATCH/properties/desired/?$version=${patch.$version}`, Buffer.from(JSON.stringify(patch)));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.transport.close();
    for (const resolve of this.inflight.values()) resolve(false);
    this.inflight.clear();
    if (!this.connected) return;
    const eventsTopic = `devices/${this.deviceId}/messages/events`;
    // IoT Hub forwards a Will message as telemetry when the connection ends without DISCONNECT.
    if (!this.graceful && this.will && (this.will.topic === eventsTopic || this.will.topic.startsWith(`${eventsTopic}/`))
      && this.hub.devices.has(this.deviceId)) {
      // This runs in a socket or timer callback, where an error would end the process.
      try {
        const { properties, systemProperties } = parsePropertyBag(this.will.topic.slice(eventsTopic.length + 1));
        this.router.ingestDeviceMessage(this.hub, this.deviceId, { body: this.will.payload, properties: { ...properties, 'iothub-MessageType': 'Will' }, systemProperties });
      } catch (error) {
        console.error(`[globalstack] IoT Hub: a Will message was not processed: ${JSON.stringify(String(error?.message).slice(0, 1024))}`);
      }
    }
    this.router.detachSession(this.hub, this.deviceId, this);
  }
}

function websocketFrame(opcode, payload) {
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

// MQTT over WebSockets on /$iothub/websocket with the mqtt subprotocol, sharing the TLS listener.
function upgradeWebSocket(socket, initial, createSession, isAllowed) {
  let pending = initial;
  const onData = chunk => {
    pending = Buffer.concat([pending, chunk]);
    tryUpgrade();
  };
  const reject = (status, reason) => {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
  };
  function tryUpgrade() {
    const end = pending.indexOf('\r\n\r\n');
    if (end < 0) {
      if (pending.length > 16 * 1024) { socket.off('data', onData); reject(431, 'Request Header Fields Too Large'); }
      return;
    }
    socket.off('data', onData);
    const [requestLine, ...headerLines] = pending.subarray(0, end).toString('latin1').split('\r\n');
    const headers = Object.fromEntries(headerLines.map(line => {
      const index = line.indexOf(':');
      return [line.slice(0, index).trim().toLowerCase(), line.slice(index + 1).trim()];
    }));
    if (!isAllowed(headers)) return reject(403, 'Forbidden');
    const [method, target] = requestLine.split(' ');
    const protocols = String(headers['sec-websocket-protocol'] ?? '').split(',').map(value => value.trim().toLowerCase());
    if (method !== 'GET' || target?.split('?')[0] !== '/$iothub/websocket') return reject(404, 'Not Found');
    if (String(headers.upgrade ?? '').toLowerCase() !== 'websocket' || !headers['sec-websocket-key'] || !protocols.includes('mqtt')) {
      return reject(400, 'Bad Request');
    }
    const accept = createHash('sha1').update(`${headers['sec-websocket-key']}${websocketGuid}`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\nsec-websocket-protocol: mqtt\r\n\r\n`);
    const session = createSession({
      write: data => socket.write(websocketFrame(0x2, data)),
      close: () => { if (!socket.destroyed) socket.end(websocketFrame(0x8, Buffer.alloc(0))); },
    });
    let frames = pending.subarray(end + 4);
    const readFrames = chunk => {
      if (chunk) frames = Buffer.concat([frames, chunk]);
      while (frames.length >= 2) {
        const opcode = frames[0] & 0x0f;
        if ((frames[1] & 0x80) === 0) return session.close();
        let length = frames[1] & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (frames.length < 4) return;
          length = frames.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (frames.length < 10) return;
          const big = frames.readBigUInt64BE(2);
          if (big > BigInt(maxPacketBytes * 2)) return session.close();
          length = Number(big);
          offset = 10;
        }
        if (frames.length < offset + 4 + length) return;
        const mask = frames.subarray(offset, offset + 4);
        const payload = Buffer.from(frames.subarray(offset + 4, offset + 4 + length));
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        frames = frames.subarray(offset + 4 + length);
        if (opcode === 0x0 || opcode === 0x2) session.feed(payload);
        else if (opcode === 0x8) return session.close();
        else if (opcode === 0x9) socket.write(websocketFrame(0xa, payload));
        else if (opcode !== 0xa) return session.close();
      }
    };
    socket.on('data', readFrames);
    socket.on('close', () => session.close());
    readFrames();
  }
  socket.on('data', onData);
  tryUpgrade();
}

export function createIotHubMqttServer({ router, tls, connectTimeoutMs = 10_000, recordConnection }) {
  const server = createTlsServer({ key: tls.key, cert: tls.cert, ALPNProtocols: ['mqtt', 'http/1.1'] });
  const isAllowedHost = createHostAllowlist(), isAllowedOrigin = createOriginAllowlist();
  const isAllowed = ({ host, origin }) => isAllowedHost(host) && isAllowedOrigin(origin, host);
  if (recordConnection) server.maxConnections = 256;
  server.on('secureConnection', socket => {
    const record = recordConnection?.(socket, 'mqtt', 'iotHubMqtt');
    if (record === null) return socket.destroy();
    socket.setNoDelay(true);
    socket.on('error', () => {});
    const idle = setTimeout(() => socket.destroy(), connectTimeoutMs);
    if (record) socket.once('close', () => clearTimeout(idle));
    const createSession = transport => {
      if (record) clearTimeout(idle);
      return new IotHubMqttSession({ router, transport, connectTimeoutMs, record });
    };
    socket.once('data', first => {
      if (!record) clearTimeout(idle);
      if (first[0] === 0x10) {
        const session = createSession({ write: data => { if (!socket.destroyed) socket.write(data); }, close: () => socket.destroy() });
        socket.on('data', chunk => session.feed(chunk));
        socket.on('close', () => session.close());
        session.feed(first);
      } else {
        upgradeWebSocket(socket, first, createSession, isAllowed);
      }
    });
  });
  return server;
}

// A short-lived self-signed certificate for the local MQTT endpoint; clients trust it through NODE_EXTRA_CA_CERTS or their CA option.
export async function generateLocalCertificate({ directory, hostnames = ['*.azure-devices.net', 'localhost'] }) {
  const certFile = join(directory, 'iothub-mqtt-cert.pem');
  const keyFile = join(directory, 'iothub-mqtt-key.pem');
  await exec('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', keyFile, '-out', certFile,
    '-days', '30', '-subj', '/CN=GlobalStack local IoT Hub', '-addext',
    `subjectAltName=${[...hostnames.map(name => `DNS:${name}`), 'IP:127.0.0.1'].join(',')}`], { timeout: 15000 });
  return { certFile, keyFile, cert: await readFile(certFile), key: await readFile(keyFile) };
}
