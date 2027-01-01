import { isSecret } from '../../core/src/local-keys.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { listActionResultForResourceId } from '../../core/src/resource-store.mjs';
import { parseBoundedJson } from '../../core/src/json-limits.mjs';

const type = 'microsoft.containerregistry/registries';
const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const reference = /^(?:sha256:[0-9a-f]{64}|[\w][\w.-]{0,127})$/;
const repository = /^[a-z0-9]+(?:(?:[._/]|__|-+)[a-z0-9]+)*$/;
const imageTypes = new Set(['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json']);
const indexTypes = new Set(['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json']);

function reply(res, status, data, headers = {}) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data) ?? '');
  res.writeHead(status, { 'Docker-Distribution-Api-Version': 'registry/2.0', 'Content-Type': 'application/json',
    'Content-Length': bytes.length, ...headers });
  res.end(bytes);
}

function fail(res, status, code, headers) {
  reply(res, status, { errors: [{ code, message: code.replaceAll('_', ' ').toLowerCase() }] }, headers);
}

function validManifest(json, media, objects, repo) {
  if (json?.schemaVersion !== 2 || (json.mediaType && json.mediaType !== media)) return false;
  const index = indexTypes.has(media);
  if (!index && (!imageTypes.has(media) || !Array.isArray(json.layers))) return false;
  const refs = index ? json.manifests : [json.config, ...json.layers];
  return Array.isArray(refs) && refs.every(ref => {
    const item = objects.get(repo + (index ? '/manifests/' : '/blobs/') + ref?.digest);
    return item && item.hash === ref.digest && item.bytes.length === ref.size;
  });
}

// In-memory per emulator world. No host Docker access, remote fetches or shared layer cache.
export function createRegistryDistribution(store, { maxBytes = 64 * 1024 * 1024, maxEntries = 4096, now = Date.now } = {}) {
  const instances = new Map();
  let inflight = 0;

  function room(bytes, entries, source = instances) {
    let total = inflight + bytes;
    for (const { objects, uploads } of source.values()) {
      entries += objects.size + uploads.size;
      for (const [key, item] of objects) if (key.endsWith('/' + item.hash)) total += item.bytes.length;
      for (const upload of uploads.values()) total += upload.size;
    }
    return total <= maxBytes && entries <= maxEntries;
  }

  async function serve(req, res, hostName) {
    const [path, query] = req.url.split('?');
    const method = req.method;
    const read = method === 'GET' || method === 'HEAD';
    const root = path === '/v2/' || path === '/v2';
    const basic = /^Basic ([a-z0-9+/]+=*)$/i.exec(req.headers.authorization ?? '');
    const bytesIn = basic && Buffer.from(basic[1], 'base64');
    const credentials = bytesIn && bytesIn.toString('base64') === basic[1] ? bytesIn.toString() : '';
    const name = hostName || (root ? credentials.split(':')[0] : path.split('/')[2]);
    const matches = [...store.resources.values()].filter(r => r.type?.toLowerCase() === type &&
      r.name.toLowerCase() === name?.toLowerCase());
    const registry = matches.length === 1 && matches[0];
    const admin = registry && registry.properties.adminUserEnabled === true && listActionResultForResourceId(registry.id, 'listCredentials');
    if (!admin || !admin.passwords.some(p => isSecret(credentials, admin.username + ':' + p.value))) {
      return fail(res, 401, 'UNAUTHORIZED', { 'WWW-Authenticate': 'Basic realm="GlobalStack"' });
    }
    if (root && read) return reply(res, 200, {});
    const prefix = hostName ? '/v2/' : '/v2/' + name + '/';
    if (!path.startsWith(prefix)) return fail(res, 404, 'NAME_UNKNOWN');
    const route = /^(.+)\/(blobs\/uploads|blobs|manifests|tags)\/([^/]*)$/.exec(path.slice(prefix.length));
    if (!route || route[1].length > 255 || !repository.test(route[1])) return fail(res, 404, 'NAME_UNKNOWN');
    const [, repo, action, ref] = route;
    for (const { uploads } of instances.values()) {
      for (const [id, item] of uploads) if (item.expires <= now()) uploads.delete(id);
    }
    const key = registry.id.toLowerCase();
    if (!instances.has(key)) instances.set(key, { objects: new Map(), uploads: new Map() });
    const { objects, uploads } = instances.get(key);
    const base = repo + '/' + action + '/';
    const full = base + ref;
    if (read && action === 'tags' && ref === 'list') {
      const start = repo + '/manifests/';
      const tags = [...objects.keys()].filter(k => k.startsWith(start) && !k.slice(start.length).includes(':'));
      return reply(res, 200, { name: repo, tags: tags.map(k => k.slice(start.length)).sort() });
    }
    const upload = action === 'blobs/uploads';
    if (!upload && read) {
      const item = objects.get(full);
      if (!item) return fail(res, 404, action === 'blobs' ? 'BLOB_UNKNOWN' : 'MANIFEST_UNKNOWN');
      return reply(res, 200, item.bytes, { 'Content-Type': item.media, 'Docker-Content-Digest': item.hash });
    }
    const location = prefix + base;
    const offset = item => ({ Location: location + item.id, 'Docker-Upload-UUID': item.id, Range: '0-' + Math.max(0, item.size - 1) });
    if (upload && !ref && method === 'POST') {
      if (!room(0, 1) || uploads.size >= 64) return fail(res, 429, 'TOOMANYREQUESTS');
      const item = { id: randomUUID(), repo, chunks: [], size: 0, expires: now() + 600000 };
      uploads.set(item.id, item);
      return reply(res, 202, undefined, offset(item));
    }
    const item = uploads.get(ref);
    if (upload) {
      if (!item || item.repo !== repo) return fail(res, 404, 'BLOB_UPLOAD_UNKNOWN');
      if (read) return reply(res, 204, undefined, offset(item));
      if (method === 'DELETE') {
        uploads.delete(ref);
        return reply(res, 204);
      }
    }
    if (!(upload && ['PATCH', 'PUT'].includes(method)) && !(action === 'manifests' && method === 'PUT' && reference.test(ref))) {
      return fail(res, 405, 'UNSUPPORTED');
    }
    let size = 0;
    const chunks = [];
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        if (!room(chunk.length, 0) || (!upload && size + chunk.length > 4194304)) {
          req.resume();
          return fail(res, 413, 'SIZE_INVALID');
        }
        chunks.push(chunk);
        size += chunk.length;
        inflight += chunk.length;
      }
    } finally {
      inflight -= size;
    }
    if (store.resources.get(key) !== registry || registry.properties.adminUserEnabled !== true) {
      return fail(res, 401, 'UNAUTHORIZED', { 'WWW-Authenticate': 'Basic realm="GlobalStack"' });
    }
    if (instances.get(key)?.objects !== objects) return fail(res, 404, 'NAME_UNKNOWN');
    if (upload) {
      if (uploads.get(ref) !== item) return fail(res, 404, 'BLOB_UPLOAD_UNKNOWN');
      const range = req.headers['content-range'];
      if (range && range !== item.size + '-' + (item.size + size - 1)) return fail(res, 416, 'RANGE_INVALID', offset(item));
      if (method === 'PATCH') {
        if (item.chunks.length >= 4096) return fail(res, 413, 'SIZE_INVALID');
        if (size) item.chunks.push(Buffer.concat(chunks));
        item.size += size;
        return reply(res, 202, undefined, offset(item));
      }
      const bytes = Buffer.concat([...item.chunks, ...chunks]);
      const hash = digest(bytes);
      if (hash !== new URLSearchParams(query).get('digest')) return fail(res, 400, 'DIGEST_INVALID');
      uploads.delete(ref);
      const target = repo + '/blobs/' + hash;
      objects.set(target, { bytes, hash, media: 'application/octet-stream' });
      return reply(res, 201, undefined, { Location: prefix + target, 'Docker-Content-Digest': hash });
    }
    const bytes = Buffer.concat(chunks);
    const hash = digest(bytes);
    if (ref.includes(':') && ref !== hash) return fail(res, 400, 'DIGEST_INVALID');
    let json;
    try { json = parseBoundedJson(bytes.toString()); } catch { return fail(res, 400, 'MANIFEST_INVALID'); }
    const media = req.headers['content-type']?.split(';')[0];
    if (!validManifest(json, media, objects, repo)) return fail(res, 400, 'MANIFEST_INVALID');
    if (!room(size, 2)) return fail(res, 413, 'SIZE_INVALID');
    const manifest = objects.get(base + hash) ?? { bytes, hash, media };
    objects.set(base + hash, manifest);
    objects.set(full, manifest);
    return reply(res, 201, undefined, { Location: location + hash, 'Docker-Content-Digest': hash });
  }

  return {
    // Incomplete uploads and their session URLs are scoped to one running world.
    committed() {
      return [...instances].filter(([, state]) => state.objects.size)
        .map(([id, { objects }]) => [id, new Map([...objects].map(([path, item]) =>
          [path, path.endsWith('/' + item.hash) ? item : item.hash]))]);
    },
    restore(entries) {
      if (!entries.length) { instances.clear(); return; }
      const restored = new Map();
      const registries = new Set([...store.resources.values()].filter(r => r.type?.toLowerCase() === type).map(r => r.id.toLowerCase()));
      for (const [id, objects] of entries) {
        if (!registries.has(id) || restored.has(id) || !(objects instanceof Map)) throw new Error('Invalid registry resource');
        for (const [path, value] of objects) {
          const parts = /^(.+)\/(blobs|manifests)\/([^/]+)$/.exec(path);
          if (!parts || !repository.test(parts[1]) || !reference.test(parts[3])) throw new Error('Invalid registry path');
          const [, repo, kind, ref] = parts;
          if (typeof value === 'string') {
            const target = objects.get(repo + '/manifests/' + value);
            if (kind !== 'manifests' || ref.includes(':') || target?.hash !== value) throw new Error('Invalid registry tag');
            objects.set(path, target);
          } else if (!Buffer.isBuffer(value?.bytes) || value.hash !== ref || digest(value.bytes) !== ref ||
            !(kind === 'blobs' ? value.media === 'application/octet-stream' : imageTypes.has(value.media) || indexTypes.has(value.media))) {
            throw new Error('Invalid registry object');
          }
        }
        restored.set(id, { objects, uploads: new Map() });
      }
      if (!room(0, 0, restored)) throw new Error('Registry size limit exceeded');
      instances.clear();
      for (const [id, state] of restored) instances.set(id, state);
    },
    remove(resource) { if (resource?.type?.toLowerCase() === type) instances.delete(resource.id.toLowerCase()); },
    handler(req) {
      const host = req.headers.host?.toLowerCase().split(':')[0];
      const name = /^([a-z0-9]+)\.azurecr\.io$/.exec(host)?.[1];
      if (!name && (!['localhost', '127.0.0.1'].includes(host) || !/^\/v2(?:\/|$)/.test(req.url))) return null;
      return (request, response) => serve(request, response, name).catch(() => {
        if (!response.headersSent) fail(response, 500, 'UNKNOWN');
        else response.destroy();
      });
    },
  };
}
