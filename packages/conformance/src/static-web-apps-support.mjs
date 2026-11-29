import assert from 'node:assert/strict';
import { request } from 'node:http';
import { crc32, deflateRawSync } from 'node:zlib';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { createStaticWebAppsServer } from '../../azure-data-plane/src/static-web-apps-router.mjs';

export const subscription = '00000000-0000-0000-0000-000000000000';
export const group = `/subscriptions/${subscription}/resourceGroups/swa`;

// Builds a zip archive with deflated entries, as the deploy action uploads.
export function zip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.from(typeof content === 'string' ? content : JSON.stringify(content));
    const compressed = deflateRawSync(data), nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(data), 16); central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, compressed);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + compressed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(entries).length, 8); end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

export function send(port, { host, path = '/', method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { ...(host ? { host } : {}), ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

export async function startEnvironment(t, runtimeOptions = {}) {
  const servers = [];
  const listen = async server => { servers.push(server); await new Promise(done => server.listen(0, '127.0.0.1', done)); return server.address().port; };
  t.after(async () => { for (const server of servers) { server.closeAllConnections?.(); await new Promise(done => server.close(done)); } });
  const store = new ResourceStore();
  const runtime = createEmulatorRuntime({ store, ...runtimeOptions });
  t.after(() => runtime.dispose());
  const arm = await listen(createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource }));
  const swa = await listen(createStaticWebAppsServer(runtime.staticWebAppsRouter));
  async function armCall(method, id, body, expected) {
    const separator = id.includes('?') ? '&' : '?';
    const response = await fetch(`http://127.0.0.1:${arm}${id}${separator}api-version=2023-12-01`, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    if (expected !== undefined) assert.equal(response.status, expected, `${method} ${id}: ${text}`);
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  await armCall('PUT', group, { location: 'westus2' });
  return { store, runtime, arm, swa, armCall, listen };
}

export async function deploy(env, siteId, files, { environment, token } = {}) {
  const apiKey = token ?? (await env.armCall('POST', `${siteId}/listSecrets`, undefined, 200)).body.properties.apiKey;
  const query = environment ? `?environment=${environment}` : '';
  return send(env.swa, { path: `/_globalstack/staticsites/deploy${query}`, method: 'POST',
    headers: { authorization: apiKey, 'content-type': 'application/zip' }, body: zip(files) });
}
