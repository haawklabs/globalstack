import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { withHostAllowlist } from '../../core/src/host-allowlist.mjs';
import { URL } from 'node:url';
import { checkJsonShape, readRequestBody, refuseComplexJson } from '../../core/src/json-limits.mjs';

async function readBody(req) {
  const text = (await readRequestBody(req)).toString('utf8');
  if (!text) return null;
  checkJsonShape(text);
  try {
    return JSON.parse(text);
  } catch {
    return { __invalidJson: true, raw: text.slice(0, 500) };
  }
}

function sendJson(res, status, body, headers = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body, null, 2);
  res.writeHead(status, {
    ...(payload ? { 'content-type': 'application/vnd.microsoft.appconfig.kv+json; charset=utf-8' } : {}),
    'content-length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function sendError(res, status, code, message) {
  res.explainError?.({ code });
  sendJson(res, status, {
    type: 'https://azconfig.io/errors',
    title: code,
    name: code,
    status,
    detail: message,
  }, { 'content-type': 'application/problem+json; charset=utf-8' });
}

function requireAuth(req) {
  const auth = String(req.headers.authorization ?? '');
  if (!auth.match(/^Bearer\s+.+/i)) {
    return { status: 401, code: 'Unauthorized', message: 'Request is missing a Bearer authorization token.' };
  }
  return null;
}

function requireApiVersion(url) {
  const apiVersion = url.searchParams.get('api-version');
  if (!apiVersion) return { status: 400, code: 'ApiVersionParameterRequired', message: 'The api-version query parameter is required.' };
  if (!['1.0', '2023-11-01'].includes(apiVersion)) {
    return { status: 400, code: 'UnsupportedApiVersion', message: `The api-version '${apiVersion}' is not supported by this local App Configuration surface.` };
  }
  return null;
}

function storeFromHost(host) {
  const hostname = String(host ?? '').trim().split(':')[0].toLowerCase();
  if (!hostname.endsWith('.azconfig.io')) return null;
  return hostname.split('.')[0] || null;
}

function isObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function etagFor(record) {
  return `"${createHash('sha256').update(`${record.key}:${record.label ?? ''}:${record.value}:${record.revision}`).digest('hex').slice(0, 32)}"`;
}

function recordBody(record) {
  return {
    key: record.key,
    label: record.label,
    content_type: record.contentType,
    value: record.value,
    tags: record.tags,
    locked: record.locked,
    last_modified: record.lastModified,
    etag: record.etag,
  };
}

export class AppConfigurationRouter {
  constructor() {
    this.stores = new Map();
  }

  registerStore({ storeName, endpoint, id }) {
    const name = String(storeName);
    const existing = this.stores.get(name.toLowerCase());
    this.stores.set(name.toLowerCase(), {
      storeName: name, id,
      endpoint: endpoint ?? `https://${name}.azconfig.io`,
      keyValues: id != null && existing?.id?.toLowerCase() === id.toLowerCase() ? existing.keyValues : new Map(),
    });
  }

  unregisterStore(storeName) {
    this.stores.delete(String(storeName).toLowerCase());
  }

  key(store, key, label = null) {
    return `${store.storeName.toLowerCase()}\0${String(key)}\0${label ?? ''}`;
  }

  upsertKeyValue({ storeName, key, label = null, value, contentType = null, tags = {} }) {
    const store = this.stores.get(String(storeName).toLowerCase());
    if (!store) throw new Error(`App Configuration store ${storeName} is not registered in the local router.`);
    const now = new Date().toISOString();
    const mapKey = this.key(store, key, label);
    const existing = store.keyValues.get(mapKey);
    const record = {
      key,
      label,
      value,
      contentType,
      tags,
      locked: existing?.locked ?? false,
      revision: randomUUID(),
      lastModified: now,
    };
    record.etag = etagFor(record);
    store.keyValues.set(mapKey, record);
    return record;
  }

  handler() {
    return refuseComplexJson(async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      const method = req.method.toUpperCase();

      if (method === 'GET' && url.pathname.startsWith('/_globalstack/app-configuration/stores/')) {
        const [, , , , storeName, collection] = url.pathname.split('/');
        let decodedStore;
        try { decodedStore = decodeURIComponent(storeName ?? '').toLowerCase(); }
        catch { return sendError(res, 400, 'InvalidRequest', 'Malformed percent-encoding in request path.'); }
        const store = this.stores.get(decodedStore);
        if (!store) return sendError(res, 404, 'StoreNotFound', `The configuration store '${storeName}' was not found.`);
        if (collection === 'kv') return sendJson(res, 200, { items: [...store.keyValues.values()].map(recordBody) });
        return sendError(res, 404, 'GlobalStackRouteNotImplemented', `No App Configuration inspection route handles ${url.pathname}.`);
      }

      const authError = requireAuth(req);
      if (authError) return sendError(res, authError.status, authError.code, authError.message);

      const versionError = requireApiVersion(url);
      if (versionError) return sendError(res, versionError.status, versionError.code, versionError.message);

      const storeName = storeFromHost(req.headers.host);
      if (!storeName) return sendError(res, 404, 'StoreNotFound', 'The App Configuration host was not found.');
      const store = this.stores.get(storeName.toLowerCase());
      if (!store) return sendError(res, 404, 'StoreNotFound', `The configuration store '${storeName}' was not found.`);

      let parts;
      try { parts = url.pathname.split('/').filter(Boolean).map(segment => decodeURIComponent(segment)); }
      catch { return sendError(res, 400, 'InvalidRequest', 'Malformed percent-encoding in request path.'); }
      const [collection, key] = parts;
      if (!['kv', 'locks'].includes(collection)) {
        return sendError(res, 501, 'GlobalStackRouteNotImplemented', `No App Configuration data-plane route handles ${url.pathname}.`);
      }

      if (!key) {
        if (collection !== 'kv' || method !== 'GET') return sendError(res, 405, 'MethodNotAllowed', 'The requested collection does not support this method.');
        const selector = url.searchParams.get('key');
        const label = url.searchParams.get('label');
        const values = [...store.keyValues.values()]
          .filter(record => !selector || selector === '*' || record.key === selector)
          .filter(record => label === null || record.label === label);
        return sendJson(res, 200, { items: values.map(recordBody) });
      }

      const label = url.searchParams.get('label');
      const mapKey = this.key(store, key, label);

      if (collection === 'locks') {
        const record = store.keyValues.get(mapKey);
        if (!record) return sendError(res, 404, 'KeyValueNotFound', `The key-value '${key}' was not found.`);
        if (method === 'PUT') {
          record.locked = true;
          record.revision = randomUUID();
          record.lastModified = new Date().toISOString();
          record.etag = etagFor(record);
          return sendJson(res, 200, recordBody(record), { etag: record.etag });
        }
        if (method === 'DELETE') {
          record.locked = false;
          record.revision = randomUUID();
          record.lastModified = new Date().toISOString();
          record.etag = etagFor(record);
          return sendJson(res, 200, recordBody(record), { etag: record.etag });
        }
        return sendError(res, 405, 'MethodNotAllowed', 'Lock resources support PUT and DELETE.');
      }

      if (method === 'GET') {
        const record = store.keyValues.get(mapKey);
        if (!record) return sendError(res, 404, 'KeyValueNotFound', `The key-value '${key}' was not found.`);
        return sendJson(res, 200, recordBody(record), { etag: record.etag });
      }

      if (method === 'PUT') {
        const ifMatch = req.headers['if-match'];
        const ifNoneMatch = req.headers['if-none-match'];
        const existing = store.keyValues.get(mapKey);
        if (existing?.locked) {
          return sendError(res, 409, 'KeyValueLocked', 'The key-value is locked and cannot be modified.');
        }
        if (ifNoneMatch === '*' && existing) {
          return sendError(res, 412, 'PreconditionFailed', 'The provided If-None-Match value does not allow updating an existing key-value.');
        }
        if (ifMatch && ifMatch !== '*' && existing?.etag !== ifMatch) {
          return sendError(res, 412, 'PreconditionFailed', 'The provided If-Match value does not match the current ETag.');
        }
        const body = await readBody(req);
        if (body?.__invalidJson || typeof body?.value !== 'string') {
          return sendError(res, 400, 'BadRequest', 'Key-value value must be a string.');
        }
        if (Object.hasOwn(body, 'content_type') && body.content_type !== null && typeof body.content_type !== 'string') {
          return sendError(res, 400, 'BadRequest', 'content_type must be a string or null.');
        }
        if (Object.hasOwn(body, 'tags') && !isObject(body.tags)) {
          return sendError(res, 400, 'BadRequest', 'tags must be an object when provided.');
        }
        const record = this.upsertKeyValue({
          storeName: store.storeName,
          key,
          label,
          value: body.value,
          contentType: body.content_type ?? null,
          tags: body.tags ?? {},
        });
        return sendJson(res, existing ? 200 : 201, recordBody(record), { etag: record.etag });
      }

      if (method === 'DELETE') {
        const ifMatch = req.headers['if-match'];
        const record = store.keyValues.get(mapKey);
        if (!record) return sendError(res, 404, 'KeyValueNotFound', `The key-value '${key}' was not found.`);
        if (ifMatch && ifMatch !== '*' && record.etag !== ifMatch) {
          return sendError(res, 412, 'PreconditionFailed', 'The provided If-Match value does not match the current ETag.');
        }
        if (record.locked) {
          return sendError(res, 409, 'KeyValueLocked', 'The key-value is locked and cannot be deleted.');
        }
        store.keyValues.delete(mapKey);
        return sendJson(res, 200, recordBody(record), { etag: record.etag });
      }

      return sendError(res, 405, 'MethodNotAllowed', `Method ${method} is not supported for App Configuration key-values.`);
    }, sendError);
  }
}

export function createAppConfigurationRouter() {
  return new AppConfigurationRouter();
}

export function createAppConfigurationRouterServer(router = createAppConfigurationRouter()) {
  return createServer(withHostAllowlist(router.handler()));
}
