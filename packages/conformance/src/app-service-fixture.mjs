import { createServer, request as httpRequest } from 'node:http';
import { crc32, deflateRawSync } from 'node:zlib';

export const subscriptionId = '00000000-0000-0000-0000-000000000000';
export const token = { authorization: 'Bearer globalstack-local-token' };

// A minimal zip writer for test packages: entries are deflated unless stored is set.
export function zip(files, { stored = false } = {}) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content), packed = stored ? data : deflateRawSync(data), nameBytes = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6); header.writeUInt16LE(stored ? 0 : 8, 8);
    header.writeUInt32LE(crc32(data), 14); header.writeUInt32LE(packed.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x0314, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x800, 8); central.writeUInt16LE(stored ? 0 : 8, 10);
    central.writeUInt32LE(crc32(data), 16); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); central.writeUInt32LE(offset, 42);
    locals.push(header, nameBytes, packed); centrals.push(central, nameBytes);
    offset += header.length + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

export async function listen(server) {
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${server.address().port}`;
}

export async function close(server) {
  server.closeAllConnections?.();
  await new Promise(done => server.close(done));
}

/**
 * A provisioner that runs no container: each worker is an in-process HTTP server reporting what it was started with.
 * A test sets onStart to delay or refuse a start.
 */
export function fakeAppServiceProvisioner() {
  const started = [];
  const provision = async ({ resource, content, signal }) => {
    await fake.onStart?.({ resource, content, signal });
    const settings = Object.fromEntries((resource.properties?.siteConfig?.appSettings ?? []).map(item => [item.name, item.value]));
    const server = createServer((req, res) => {
      const body = JSON.stringify({ worker: resource.name, image: resource.properties?.siteConfig?.linuxFxVersion ?? null,
        deploymentId: content?.deploymentId ?? null, files: content ? [...content.files.keys()].sort() : [],
        version: content?.files.get('version.txt')?.toString() ?? null, settings, path: req.url, host: req.headers.host });
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(body);
    });
    const origin = await listen(server);
    const worker = { resource: resource.id, origin, disposed: false };
    started.push(worker);
    return { origin, dispose: async () => { worker.disposed = true; await close(server); } };
  };
  const fake = { provision, started, onStart: null, running: () => started.filter(item => !item.disposed) };
  return fake;
}

export async function request(origin, path, { method = 'GET', host, headers = {}, body } = {}) {
  const url = new URL(path, origin);
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers: { ...(host ? { host } : {}), ...(body !== undefined ? { 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
