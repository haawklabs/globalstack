import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { forwardedHost, hostnameFromHeader, withHostAllowlist } from '../../core/src/host-allowlist.mjs';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';
import { isSecret } from '../../core/src/local-keys.mjs';
import { URL } from 'node:url';
import { invalidRequest } from './service-errors.mjs';
import { checkJsonShape, readRequestBody } from '../../core/src/json-limits.mjs';

const maxTwinBytes = 32 * 1024;

async function readBody(req, maxBytes) {
  const text = (await readRequestBody(req, maxBytes)).toString('utf8');
  if (!text) return null;
  checkJsonShape(text);
  try {
    return JSON.parse(text);
  } catch {
    return { __invalidJson: true };
  }
}

function sendJson(res, status, body, headers = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body, null, 2);
  res.writeHead(status, {
    ...(payload ? { 'content-type': 'application/json' } : {}),
    'content-length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function sendError(res, status, code, message) {
  sendJson(res, status, { error: { code, message } });
}

function instanceKey(instanceName) {
  return String(instanceName ?? '').toLowerCase();
}

export const isDigitalTwinsHost = host => hostnameFromHeader(host).endsWith('.digitaltwins.azure.net');

function requireApiVersion(url) {
  const apiVersion = url.searchParams.get('api-version');
  if (!apiVersion) return { status: 400, code: 'ApiVersionParameterRequired', message: 'The api-version query parameter is required.' };
  if (!['2023-10-31', '2022-05-31'].includes(apiVersion)) {
    return { status: 400, code: 'UnsupportedApiVersion', message: `The api-version '${apiVersion}' is not supported by this local Digital Twins surface.` };
  }
  return null;
}

function requireAuth(req) {
  const token = /^Bearer[ \t]+(\S+)$/i.exec(String(req.headers.authorization ?? ''))?.[1];
  if (isSecret(token, localIdentity.accessToken) ||
      (!process.env.GLOBALSTACK_AZURE_ACCESS_TOKEN && token === 'globalstack-local-token')) return null;
  return { status: 401, code: 'Unauthorized', message: 'The access token is invalid or missing.' };
}

function etagFor(value) {
  return `W/"${createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)}"`;
}

function modelId(model) {
  return model?.['@id'] ?? model?.id ?? null;
}

function ensureObject(value, code, message) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.__invalidJson) {
    throw invalidRequest(code, message);
  }
  return value;
}

function patchParts(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw invalidRequest('JsonPatchInvalid', 'JSON Patch path is required.');
  }
  const parts = path.split('/').slice(1).map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'));
  if (parts.some(part => ['__proto__', 'constructor', 'prototype'].includes(part))) {
    throw invalidRequest('JsonPatchInvalid', 'Prototype keys are not supported in twin patches.');
  }
  return parts;
}

function patchPath(target, { op, path, value }) {
  const parts = patchParts(path);
  const key = parts.pop();
  const missing = () => invalidRequest('JsonPatchInvalid', `JSON Patch path '${path}' does not exist.`);
  let cursor = target;
  for (const part of parts) {
    if (!Object.hasOwn(cursor, part) || !cursor[part] || typeof cursor[part] !== 'object') throw missing();
    cursor = cursor[part];
  }
  if (op !== 'add' && !Object.hasOwn(cursor, key)) throw missing();
  if (Array.isArray(cursor)) {
    const index = op === 'add' && key === '-' ? cursor.length : /^(0|[1-9]\d*)$/.test(key) ? Number(key) : -1;
    if (index < 0 || index > cursor.length) {
      throw invalidRequest('JsonPatchInvalid', 'JSON Patch array index is invalid.');
    }
    if (op === 'add') cursor.splice(index, 0, value);
    else if (op === 'remove') cursor.splice(index, 1);
    else cursor[index] = value;
    return;
  }
  if (op === 'remove') delete cursor[key];
  else cursor[key] = value;
}

function applyPatch(twin, patch) {
  if (!Array.isArray(patch)) {
    throw invalidRequest('JsonPatchInvalid', 'JSON Patch body must be an array.');
  }
  for (const operation of patch) {
    if (!['add', 'replace', 'remove'].includes(operation?.op)) {
      throw invalidRequest('JsonPatchInvalid', `JSON Patch operation '${operation?.op}' is not supported.`);
    }
    patchPath(twin, operation);
  }
}

export class DigitalTwinsRouter {
  constructor() {
    this.instances = new Map();
  }

  registerInstance({ instanceName, hostName, id, publicNetworkAccess }) {
    const key = instanceKey(id?.startsWith('/') ? id : instanceName);
    const current = this.instances.get(key);
    const instance = id && current?.id?.toLowerCase() === id.toLowerCase() ? current
      : { models: new Map(), twins: new Map(), relationships: new Map() };
    this.instances.set(key, Object.assign(instance, {
      instanceName, id, hostName: hostnameFromHeader(hostName ?? `${instanceName}.api.eastus.digitaltwins.azure.net`), publicNetworkAccess,
    }));
  }

  unregisterInstance(key) {
    this.instances.delete(instanceKey(key));
  }

  instanceForHost(host) {
    const name = hostnameFromHeader(host);
    let match;
    for (const instance of this.instances.values()) {
      if (instance.hostName !== name) continue;
      if (match) return null;
      match = instance;
    }
    return match;
  }

  handler({ authorize = null } = {}) {
    return async (req, res) => {
      let url;
      try { url = new URL(req.url, 'http://localhost'); }
      catch { return sendError(res, 400, 'InvalidRequest', 'Invalid request target.'); }
      const method = req.method.toUpperCase();
      const host = forwardedHost(req.headers) ?? req.headers.host;
      const instance = this.instanceForHost(host);
      if (!instance) return sendError(res, 404, 'DigitalTwinsInstanceNotFound', 'The Digital Twins instance host was not found.');
      const versionError = requireApiVersion(url);
      if (versionError) return sendError(res, versionError.status, versionError.code, versionError.message);
      let parts;
      try { parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); }
      catch { return sendError(res, 400, 'InvalidRequest', 'Malformed percent-encoding in request path.'); }
      const authError = authorize ? await authorize(req, instance, parts, requireAuth) : requireAuth(req);
      if (authError) return sendError(res, authError.status, authError.code, authError.message);
      const checkInstance = () => {
        if (this.instanceForHost(host) !== instance) throw invalidRequest('DigitalTwinsInstanceNotFound', 'The instance has changed.', 404);
        if (instance.publicNetworkAccess === 'Disabled') throw invalidRequest('Forbidden', 'Public network access is disabled.', 403);
      };
      const read = async maxBytes => {
        const body = await readBody(req, maxBytes);
        checkInstance();
        return body;
      };
      try {
        checkInstance();
        if (parts[0] === 'models') {
          if (method === 'POST' && parts.length === 1) {
            const body = await read();
            if (!Array.isArray(body) || body.length === 0) return sendError(res, 400, 'DTDLParserError', 'Models body must be a non-empty array.');
            const ids = new Set();
            for (const model of body) {
              const id = modelId(model);
              if (typeof id !== 'string' || !id) return sendError(res, 400, 'InvalidArgument', 'Each model requires @id.');
              if (ids.has(id) || instance.models.has(id)) return sendError(res, 409, 'ModelAlreadyExists', `Model '${id}' already exists.`);
              ids.add(id);
            }
            const created = body.map(model => {
              const id = modelId(model);
              const metadata = { id, decommissioned: false, model: structuredClone(model), etag: etagFor(model) };
              instance.models.set(id, metadata);
              return metadata;
            });
            return sendJson(res, 201, { value: created });
          }
          if (method === 'GET' && parts.length === 1) return sendJson(res, 200, { value: [...instance.models.values()] });
          if (['GET', 'DELETE'].includes(method) && parts.length === 2) {
            const model = instance.models.get(parts[1]);
            if (!model) return sendError(res, 404, 'ModelNotFound', `Model '${parts[1]}' was not found.`);
            if (method === 'DELETE') {
              const used = instance.twins.values().some(twin => twin.$metadata?.$model === model.id);
              if (used) return sendError(res, 409, 'ModelInUse', 'The model is in use.');
              instance.models.delete(parts[1]);
              return sendJson(res, 204);
            }
            return sendJson(res, 200, model);
          }
        }

        if (parts[0] === 'digitaltwins') {
          const twinId = parts[1];
          if (!twinId) return sendError(res, 400, 'InvalidArgument', 'Digital twin id is required.');

          if (method === 'PUT' && parts.length === 2) {
            const body = ensureObject(await read(maxTwinBytes), 'ValidationFailed', 'Digital twin payload must be an object.');
            const model = body.$metadata?.$model;
            if (model && !instance.models.has(model)) return sendError(res, 400, 'ValidationFailed', `Model '${model}' has not been uploaded.`);
            const twin = { ...structuredClone(body), $dtId: twinId, $etag: etagFor(body) };
            instance.twins.set(twinId, twin);
            return sendJson(res, 200, twin);
          }
          if (method === 'GET' && parts.length === 2) {
            const twin = instance.twins.get(twinId);
            if (!twin) return sendError(res, 404, 'DigitalTwinNotFound', `Digital twin '${twinId}' was not found.`);
            return sendJson(res, 200, twin);
          }
          if (method === 'PATCH' && parts.length === 2) {
            const patch = await read(maxTwinBytes);
            const twin = instance.twins.get(twinId);
            if (!twin) return sendError(res, 404, 'DigitalTwinNotFound', `Digital twin '${twinId}' was not found.`);
            const updated = structuredClone(twin);
            applyPatch(updated, patch);
            const model = updated.$metadata?.$model;
            if (updated.$dtId !== twinId || (model && !instance.models.has(model))) {
              return sendError(res, 400, 'ValidationFailed', 'The twin ID or model is invalid.');
            }
            checkJsonShape(JSON.stringify(updated));
            // Without the two fields that a PUT adds, so a twin that a PUT accepted can still be patched.
            const { $dtId, $etag, ...content } = updated;
            if (Buffer.byteLength(JSON.stringify(content)) > maxTwinBytes) {
              return sendError(res, 413, 'RequestBodyTooLarge', `The patched twin exceeds the local limit of ${maxTwinBytes} bytes.`);
            }
            updated.$etag = etagFor(updated);
            instance.twins.set(twinId, updated);
            return sendJson(res, 204);
          }
          if (method === 'DELETE' && parts.length === 2) {
            const twin = instance.twins.get(twinId);
            if (!twin) return sendError(res, 404, 'DigitalTwinNotFound', `Digital twin '${twinId}' was not found.`);
            const outgoing = instance.relationships.get(twinId);
            const incoming = [...instance.relationships.values()].flatMap(map => [...map.values()]).some(rel => rel.$targetId === twinId);
            if ((outgoing?.size ?? 0) > 0 || incoming) return sendError(res, 400, 'RelationshipsNotDeleted', `Digital twin '${twinId}' has relationships.`);
            instance.twins.delete(twinId);
            instance.relationships.delete(twinId);
            return sendJson(res, 204);
          }

          if (parts[2] === 'relationships' && (parts.length === 3 || parts.length === 4)) {
            const relationshipId = parts[3];
            const body = method === 'PUT' && relationshipId
              ? ensureObject(await read(), 'InvalidArgument', 'Relationship payload must be an object.') : null;
            const twin = instance.twins.get(twinId);
            if (!twin) return sendError(res, 404, 'DigitalTwinNotFound', `Digital twin '${twinId}' was not found.`);
            const relationships = instance.relationships.get(twinId) ?? new Map();
            if (method === 'PUT' && relationshipId) {
              if (!instance.twins.has(body.$targetId)) return sendError(res, 404, 'DigitalTwinNotFound', `Target digital twin '${body.$targetId}' was not found.`);
              const relationship = {
                ...structuredClone(body),
                $relationshipId: relationshipId,
                $sourceId: twinId,
                $etag: etagFor(body),
              };
              relationships.set(relationshipId, relationship);
              instance.relationships.set(twinId, relationships);
              return sendJson(res, 200, relationship);
            }
            if (method === 'GET' && !relationshipId) {
              const relationshipName = url.searchParams.get('relationshipName');
              const value = [...relationships.values()].filter(rel => !relationshipName || rel.$relationshipName === relationshipName);
              return sendJson(res, 200, { value });
            }
            if (method === 'GET' && relationshipId) {
              const relationship = relationships.get(relationshipId);
              if (!relationship) return sendError(res, 404, 'RelationshipNotFound', `Relationship '${relationshipId}' was not found.`);
              return sendJson(res, 200, relationship);
            }
            if (method === 'DELETE' && relationshipId) {
              if (!relationships.has(relationshipId)) return sendError(res, 404, 'RelationshipNotFound', `Relationship '${relationshipId}' was not found.`);
              relationships.delete(relationshipId);
              return sendJson(res, 204);
            }
          }
        }

        if (parts[0] === 'query' && parts.length === 1 && method === 'POST') {
          const body = ensureObject(await read(), 'InvalidArgument', 'Query payload must be an object.');
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          if (!/^SELECT\s+\*\s+FROM\s+DIGITALTWINS$/i.test(query)) return sendError(res, 400, 'InvalidQuery', 'Only SELECT * FROM DIGITALTWINS queries are supported locally.');
          return sendJson(res, 200, { value: [...instance.twins.values()] });
        }
      } catch (cause) {
        const status = cause.status >= 400 && cause.status < 500 ? cause.status : 500;
        return sendError(res, status, status === 500 ? 'InternalServerError' : cause.code ?? 'InvalidArgument', status === 500 ? 'The local service could not complete the request.' : cause.publicMessage ?? 'The request is invalid.');
      }

      return sendError(res, 404, 'RouteNotFound', `No Digital Twins data-plane route handled ${url.pathname}.`);
    };
  }
}

export function createDigitalTwinsRouter(options = {}) {
  return new DigitalTwinsRouter(options);
}

export function createDigitalTwinsRouterServer(router = createDigitalTwinsRouter()) {
  return createServer(withHostAllowlist(router.handler()));
}
