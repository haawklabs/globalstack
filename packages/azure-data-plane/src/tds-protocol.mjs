import assert from 'node:assert/strict';
import { connect } from 'node:net';

// Minimal MS-TDS 7.4 helpers for the Azure SQL gateway: framing, PRELOGIN, LOGIN7, login tokens and SQL batches.
export const packetType = { sqlBatch: 0x01, rpc: 0x03, response: 0x04, attention: 0x06, fedAuthToken: 0x08, login7: 0x10, prelogin: 0x12 };
const maxMessageBytes = 4 * 1024 * 1024;

export function packets(type, payload, packetSize = 4096) {
  const body = packetSize - 8, out = [];
  let id = 1;
  for (let offset = 0; offset < payload.length || offset === 0; offset += body) {
    const chunk = payload.subarray(offset, offset + body);
    const header = Buffer.alloc(8);
    header.writeUInt8(type, 0);
    header.writeUInt8(offset + body >= payload.length ? 0x01 : 0x00, 1);
    header.writeUInt16BE(chunk.length + 8, 2);
    header.writeUInt8(id++ % 256, 6);
    out.push(header, chunk);
    if (!payload.length) break;
  }
  return Buffer.concat(out);
}

// Reads whole TDS messages from a stream, packet by packet.
export class MessageReader {
  constructor(stream) {
    this.stream = stream; this.buffer = Buffer.alloc(0); this.waiters = []; this.ended = null;
    this.onData = chunk => {
      if (this.buffer.length + chunk.length > maxMessageBytes) return stream.destroy(new Error('TDS buffer exceeds limit'));
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.pump();
    };
    this.onEnd = error => { this.ended = error instanceof Error ? error : new Error('TDS stream ended'); this.pump(); };
    stream.on('data', this.onData); stream.on('end', this.onEnd); stream.on('close', this.onEnd); stream.on('error', this.onEnd);
  }

  nextPacket() {
    if (this.buffer.length < 8) return null;
    const length = this.buffer.readUInt16BE(2);
    if (length < 8) throw new Error('Invalid TDS packet length');
    if (this.buffer.length < length) return null;
    const packet = { type: this.buffer[0], status: this.buffer[1], header: this.buffer.subarray(0, 8), body: this.buffer.subarray(8, length), raw: this.buffer.subarray(0, length) };
    this.buffer = this.buffer.subarray(length);
    return packet;
  }

  pump() {
    while (this.waiters.length) {
      const waiter = this.waiters[0];
      try {
        let packet;
        while ((packet = this.nextPacket())) {
          waiter.parts.push(packet);
          waiter.size += packet.body.length;
          if (waiter.size > maxMessageBytes) throw new Error('TDS message exceeds limit');
          if (packet.status & 0x01) break;
        }
        const last = waiter.parts.at(-1);
        if (last && last.status & 0x01) {
          this.waiters.shift();
          waiter.resolve({ type: waiter.parts[0].type, payload: Buffer.concat(waiter.parts.map(part => part.body)), packets: waiter.parts });
          continue;
        }
        if (this.ended) { this.waiters.shift(); waiter.reject(this.ended); continue; }
        return;
      } catch (error) { this.waiters.shift(); waiter.reject(error); }
    }
  }

  read() {
    return new Promise((resolve, reject) => { this.waiters.push({ resolve, reject, parts: [], size: 0 }); this.pump(); });
  }

  detach() {
    this.stream.off('data', this.onData); this.stream.off('end', this.onEnd); this.stream.off('close', this.onEnd); this.stream.off('error', this.onEnd);
    return this.buffer;
  }
}

export const preloginOption = { version: 0x00, encryption: 0x01, instOpt: 0x02, threadId: 0x03, mars: 0x04, traceId: 0x05, fedAuthRequired: 0x06 };
export const encryption = { off: 0x00, on: 0x01, notSupported: 0x02, required: 0x03 };

export function parsePrelogin(payload) {
  const options = new Map();
  for (let offset = 0; offset < payload.length && payload[offset] !== 0xff; offset += 5) {
    const token = payload[offset], start = payload.readUInt16BE(offset + 1), length = payload.readUInt16BE(offset + 3);
    options.set(token, payload.subarray(start, start + length));
  }
  return options;
}

export function buildPrelogin(entries) {
  const header = Buffer.alloc(entries.length * 5 + 1);
  let dataOffset = header.length;
  entries.forEach(([token, data], index) => {
    header.writeUInt8(token, index * 5); header.writeUInt16BE(dataOffset, index * 5 + 1); header.writeUInt16BE(data.length, index * 5 + 3);
    dataOffset += data.length;
  });
  header.writeUInt8(0xff, header.length - 1);
  return Buffer.concat([header, ...entries.map(([, data]) => data)]);
}

const login7Fields = ['hostName', 'userName', 'password', 'appName', 'serverName', 'extension', 'clientInterface', 'language', 'database'];

const unscramble = bytes => Buffer.from(bytes.map(byte => { const value = byte ^ 0xa5; return ((value << 4) & 0xf0) | (value >> 4); }));
const scramble = bytes => Buffer.from(bytes.map(byte => ((((byte << 4) & 0xf0) | (byte >> 4)) ^ 0xa5)));

export function parseLogin7(payload) {
  assert.ok(payload.length >= 94 && payload.readUInt32LE(0) === payload.length, 'Malformed LOGIN7');
  const login = { fixed: Buffer.from(payload.subarray(0, 36)), optionFlags2: payload[25], optionFlags3: payload[27], features: [], clientId: Buffer.from(payload.subarray(72, 78)) };
  login7Fields.forEach((name, index) => {
    const offset = payload.readUInt16LE(36 + index * 4), length = payload.readUInt16LE(38 + index * 4);
    if (name === 'extension') { login.extensionOffset = length ? offset : 0; return; }
    const bytes = payload.subarray(offset, offset + length * 2);
    login[name] = (name === 'password' ? unscramble(bytes) : bytes).toString('utf16le');
  });
  login.sspiLength = payload.readUInt16LE(80);
  if (login.optionFlags3 & 0x10 && login.extensionOffset) {
    let offset = payload.readUInt32LE(login.extensionOffset);
    while (offset < payload.length && payload[offset] !== 0xff) {
      const id = payload[offset], length = payload.readUInt32LE(offset + 1);
      login.features.push({ id, data: Buffer.from(payload.subarray(offset + 5, offset + 5 + length)) });
      offset += 5 + length;
    }
  }
  const fedAuth = login.features.find(feature => feature.id === 0x02);
  if (fedAuth) {
    const options = fedAuth.data[0];
    login.fedAuth = { library: options >> 1, echo: Boolean(options & 1) };
    if (login.fedAuth.library === 0x01) {
      const length = fedAuth.data.readUInt32LE(1);
      login.fedAuth.token = fedAuth.data.subarray(5, 5 + length).toString('utf16le');
    } else login.fedAuth.workflow = fedAuth.data[1];
  }
  return login;
}

// Rebuilds LOGIN7 for the engine with SQL credentials and without the FEDAUTH feature.
export function buildLogin7(login, { userName, password, database }) {
  const fields = { ...login, userName, password, database, extension: null };
  const features = login.features.filter(feature => feature.id !== 0x02);
  const variable = [], offsets = [];
  let offset = 94;
  for (const name of login7Fields) {
    if (name === 'extension') {
      offsets.push([features.length ? offset : 0, features.length ? 4 : 0]);
      if (features.length) { variable.push(Buffer.alloc(4)); offset += 4; }
      continue;
    }
    const text = Buffer.from(String(fields[name] ?? ''), 'utf16le');
    offsets.push([offset, text.length / 2]);
    variable.push(name === 'password' ? scramble(text) : text);
    offset += text.length;
  }
  let featureBlock = Buffer.alloc(0);
  if (features.length) {
    featureBlock = Buffer.concat([...features.map(feature => { const head = Buffer.alloc(5); head.writeUInt8(feature.id); head.writeUInt32LE(feature.data.length, 1); return Buffer.concat([head, feature.data]); }), Buffer.from([0xff])]);
    variable[login7Fields.indexOf('extension')].writeUInt32LE(offset);
  }
  const fixed = Buffer.alloc(94);
  login.fixed.copy(fixed, 0, 0, 36);
  fixed.writeUInt8(login.optionFlags2 & ~0x80, 25);
  fixed.writeUInt8(features.length ? login.optionFlags3 | 0x10 : login.optionFlags3 & ~0x10, 27);
  offsets.forEach(([start, length], index) => { fixed.writeUInt16LE(start, 36 + index * 4); fixed.writeUInt16LE(length, 38 + index * 4); });
  login.clientId.copy(fixed, 72);
  for (const at of [78, 82, 86]) fixed.writeUInt16LE(offset, at);
  const payload = Buffer.concat([fixed, ...variable, featureBlock]);
  payload.writeUInt32LE(payload.length, 0);
  return payload;
}

const usVarchar = text => { const bytes = Buffer.from(text, 'utf16le'); const head = Buffer.alloc(2); head.writeUInt16LE(bytes.length / 2); return Buffer.concat([head, bytes]); };
const bVarchar = text => { const bytes = Buffer.from(text, 'utf16le'); return Buffer.concat([Buffer.from([bytes.length / 2]), bytes]); };

export function errorToken({ number, state = 1, severity = 14, message, server = '' }) {
  const body = Buffer.concat([Buffer.alloc(6), usVarchar(message), bVarchar(server), bVarchar(''), Buffer.alloc(4)]);
  body.writeUInt32LE(number, 0); body.writeUInt8(state, 4); body.writeUInt8(severity, 5);
  const head = Buffer.from([0xaa, 0, 0]); head.writeUInt16LE(body.length, 1);
  return Buffer.concat([head, body]);
}

export function doneToken(status = 0x0002) {
  const token = Buffer.alloc(13); token.writeUInt8(0xfd); token.writeUInt16LE(status, 1); return token;
}

export function fedAuthInfoToken({ stsUrl, spn }) {
  const sts = Buffer.from(stsUrl, 'utf16le'), principal = Buffer.from(spn, 'utf16le');
  const table = Buffer.alloc(4 + 9 * 2);
  table.writeUInt32LE(2, 0);
  table.writeUInt8(0x02, 4); table.writeUInt32LE(principal.length, 5); table.writeUInt32LE(table.length, 9);
  table.writeUInt8(0x01, 13); table.writeUInt32LE(sts.length, 14); table.writeUInt32LE(table.length + principal.length, 18);
  const data = Buffer.concat([table, principal, sts]);
  const head = Buffer.alloc(5); head.writeUInt8(0xee); head.writeUInt32LE(data.length, 1);
  return Buffer.concat([head, data]);
}

// Splits a response token stream into tokens. Only tokens that occur in login and DDL responses are supported.
export function parseTokens(payload) {
  const tokens = [];
  let offset = 0;
  while (offset < payload.length) {
    const type = payload[offset];
    let end;
    if ([0xe3, 0xab, 0xaa, 0xad, 0xed, 0xa9].includes(type)) end = offset + 3 + payload.readUInt16LE(offset + 1);
    else if (type === 0xee) end = offset + 5 + payload.readUInt32LE(offset + 1);
    else if ([0xfd, 0xfe, 0xff].includes(type)) end = offset + 13;
    else if (type === 0x79) end = offset + 5;
    else if (type === 0xae) {
      end = offset + 1;
      while (payload[end] !== 0xff) end += 5 + payload.readUInt32LE(end + 1);
      end += 1;
    } else return { tokens, rest: payload.subarray(offset), unknown: type };
    tokens.push({ type, raw: payload.subarray(offset, end) });
    offset = end;
  }
  return { tokens, rest: Buffer.alloc(0) };
}

export function readErrorToken(raw) {
  const number = raw.readUInt32LE(3), length = raw.readUInt16LE(9);
  return { number, state: raw[7], severity: raw[8], message: raw.subarray(11, 11 + length * 2).toString('utf16le') };
}

export function sqlBatchPayload(text) {
  const headers = Buffer.alloc(22);
  headers.writeUInt32LE(22, 0); headers.writeUInt32LE(18, 4); headers.writeUInt16LE(2, 8); headers.writeUInt32LE(1, 18);
  return Buffer.concat([headers, Buffer.from(text, 'utf16le')]);
}

export function sqlBatchText(payload) {
  const headersLength = payload.length >= 4 ? payload.readUInt32LE(0) : 0;
  return payload.subarray(headersLength).toString('utf16le');
}

export function rebuildSqlBatch(payload, text) {
  const headersLength = payload.readUInt32LE(0);
  return Buffer.concat([payload.subarray(0, headersLength), Buffer.from(text, 'utf16le')]);
}

export function negotiatedPacketSize(tokens, fallback = 4096) {
  for (const token of tokens) {
    if (token.type !== 0xe3 || token.raw[3] !== 4) continue;
    const length = token.raw[4];
    return Number(token.raw.subarray(5, 5 + length * 2).toString('utf16le')) || fallback;
  }
  return fallback;
}

export function clientLogin({ userName, password, database = 'master', serverName = 'localhost', appName = 'globalstack', packetSize = 4096 }) {
  const fixed = Buffer.alloc(36);
  fixed.writeUInt32LE(0x74000004, 4);
  fixed.writeUInt32LE(packetSize, 8);
  fixed.writeUInt32LE(0x07000000, 12);
  fixed.writeUInt32LE(process.pid, 16);
  fixed.writeUInt8(0xe0, 24);
  fixed.writeUInt8(0x03, 25);
  fixed.writeUInt32LE(0x0409, 32);
  return buildLogin7({ fixed, optionFlags2: 0x03, optionFlags3: 0, features: [], clientId: Buffer.alloc(6),
    hostName: 'globalstack', appName, serverName, clientInterface: 'globalstack-tds', language: '' }, { userName, password, database });
}

// Opens an unencrypted TDS session to a local engine (ENCRYPT_NOT_SUP) and logs in with SQL credentials.
export async function openEngineSession({ host, port, login, timeoutMs = 10000 }) {
  const socket = connect({ host, port });
  socket.setNoDelay(true);
  socket.setTimeout(timeoutMs, () => socket.destroy(new Error('Engine connection timed out')));
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  const reader = new MessageReader(socket);
  try {
    socket.write(packets(packetType.prelogin, buildPrelogin([[preloginOption.version, Buffer.from([0x10, 0, 0, 0, 0, 0])],
      [preloginOption.encryption, Buffer.from([encryption.notSupported])], [preloginOption.instOpt, Buffer.from([0])],
      [preloginOption.threadId, Buffer.alloc(4)], [preloginOption.mars, Buffer.from([0])]])));
    const prelogin = parsePrelogin((await reader.read()).payload);
    if (prelogin.get(preloginOption.encryption)?.[0] !== encryption.notSupported) throw new Error('The local SQL engine requires encryption');
    socket.write(packets(packetType.login7, login));
    const response = await reader.read();
    const { tokens } = parseTokens(response.payload);
    const errors = tokens.filter(token => token.type === 0xaa).map(token => readErrorToken(token.raw));
    const ok = tokens.some(token => token.type === 0xad);
    socket.setTimeout(0);
    return { ok, socket, reader, response, tokens, errors, packetSize: negotiatedPacketSize(tokens) };
  } catch (error) { socket.destroy(); throw error; }
}

export async function runBatch(session, text) {
  session.socket.write(packets(packetType.sqlBatch, sqlBatchPayload(text), session.packetSize));
  const response = await session.reader.read();
  const errors = parseTokens(response.payload).tokens.filter(token => token.type === 0xaa).map(token => readErrorToken(token.raw));
  if (errors.length) throw Object.assign(new Error(errors.map(error => error.message).join('; ')), { errors });
  return response;
}

// Reads the statement of an sp_executesql RPC whose only parameter is @stmt; returns null for anything else.
export function rpcStatement(payload) {
  try {
    let offset = payload.readUInt32LE(0);
    if (payload.readUInt16LE(offset) !== 0xffff || payload.readUInt16LE(offset + 2) !== 10) return null;
    offset += 6;
    offset += 1 + payload[offset] * 2 + 1;
    if (payload[offset] !== 0xe7) return null;
    const maxLength = payload.readUInt16LE(offset + 1), collation = Buffer.from(payload.subarray(offset + 3, offset + 8));
    offset += 8;
    let text;
    if (maxLength === 0xffff) {
      offset += 8;
      const chunks = [];
      for (let size = payload.readUInt32LE(offset); size; size = payload.readUInt32LE(offset)) { chunks.push(payload.subarray(offset + 4, offset + 4 + size)); offset += 4 + size; }
      offset += 4;
      text = Buffer.concat(chunks).toString('utf16le');
    } else {
      const length = payload.readUInt16LE(offset);
      text = payload.subarray(offset + 2, offset + 2 + length).toString('utf16le');
      offset += 2 + length;
    }
    return offset === payload.length ? { text, collation } : null;
  } catch { return null; }
}

export function rebuildRpcStatement(payload, text, collation) {
  const headers = payload.subarray(0, payload.readUInt32LE(0));
  const value = Buffer.from(text, 'utf16le');
  const head = Buffer.alloc(6); head.writeUInt16LE(0xffff, 0); head.writeUInt16LE(10, 2);
  const param = Buffer.from([0, 0, 0xe7, 0xff, 0xff]);
  const plp = Buffer.alloc(12); plp.writeBigUInt64LE(BigInt(value.length), 0); plp.writeUInt32LE(value.length, 8);
  return Buffer.concat([headers, head, param, collation, plp, value, Buffer.alloc(4)]);
}
