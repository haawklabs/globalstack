import { effectiveAssignment, isUnconditional } from '../../core/src/group-inventory.mjs';
import { accountAccess } from './cosmos-account-auth.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { networkOriginOf, privateLinkPath } from './private-link-access.mjs';
import { createWorkloadClaimsVerifier } from './workload-token-auth.mjs';
import { compileQuery, CosmosQueryError, runQuery } from './cosmos-query.mjs';
import { maxVectorScalars, parseBoundedJson } from '../../core/src/json-limits.mjs';

const lower = value => String(value ?? '').toLowerCase();
const simpleId = /^[a-zA-Z0-9_-]{1,128}$/;
const roles = { reader: '00000000-0000-0000-0000-000000000001', writer: '00000000-0000-0000-0000-000000000002' };


function parseItemRequest(req) {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean);
  const isQuery = lower(req.headers['x-ms-documentdb-isquery']) === 'true';
  const upsert = req.headers['x-ms-documentdb-is-upsert'];
  const partitionDelete = parts.length === 6 && parts[4] === 'operations' && parts[5] === 'partitionkeydelete' && req.method === 'POST';
  const item = parts.length === 6 && parts[4] === 'docs';
  const operation = partitionDelete ? 'deletePartition'
    : parts.length === 5 && parts[4] === 'docs' && req.method === 'POST' ? (isQuery ? 'query' : lower(upsert) === 'true' ? 'upsert' : 'create')
      : item && req.method === 'GET' && !isQuery ? 'read' : item && req.method === 'PUT' ? 'replace' : item && req.method === 'DELETE' ? 'delete' : null;
  if (url.search || parts[0] !== 'dbs' || parts[2] !== 'colls' || !operation
    || !parts.filter((_, i) => [1, 3].includes(i) || i === 5 && item).every(value => simpleId.test(value))
    || upsert !== undefined && !['true', 'false'].includes(lower(upsert))
    || isQuery && !lower(req.headers['content-type']).startsWith('application/query+json')) {
    return { error: { status: 501, code: 'NotImplemented', message: 'Only item create, upsert, replace, delete, point reads, partition deletes and single-partition queries are supported.' } };
  }
  if (req.headers['x-ms-version'] !== '2018-12-31' || !Number.isFinite(Date.parse(req.headers['x-ms-date']))
    || Math.abs(Date.now() - Date.parse(req.headers['x-ms-date'])) > 15 * 60000) {
    return { error: { status: 400, code: 'BadRequest', message: 'A supported API version and current request date are required.' } };
  }
  let partition;
  try { partition = JSON.parse(req.headers['x-ms-documentdb-partitionkey']); } catch {}
  if (!Array.isArray(partition) || partition.length !== 1 || typeof partition[0] !== 'string'
    || partition[0].length === 0 || Buffer.byteLength(partition[0]) > 2048) {
    return { error: { status: 400, code: 'BadRequest', message: 'One string partition key is required.' } };
  }
  return Object.freeze({ parts: Object.freeze(parts), partition: Object.freeze(partition), operation });
}

// Effective TTL in seconds, or null when the item never expires. Item ttl only applies when the
// container has defaultTtl set (-1 enables TTL without a default).
function effectiveTtl(container, body) {
  const defaultTtl = container.properties?.resource?.defaultTtl;
  if (defaultTtl === undefined || defaultTtl === null) return null;
  const ttl = Number.isInteger(body?.ttl) && (body.ttl > 0 || body.ttl === -1) ? body.ttl : defaultTtl;
  return ttl > 0 ? ttl : null;
}

// Bounded item operations backed by explicit trust, deployed Cosmos SQL roles,
// and a durable store.
export function createCosmosItemHandler({ resourceStore, itemStore, trusts = [], bodyTimeoutMs = 10000, operationTimeoutMs = 10000, now = () => Date.now() }) {
  assert.ok(Number.isInteger(bodyTimeoutMs) && bodyTimeoutMs >= 50 && bodyTimeoutMs <= 10000);
  assert.ok(Number.isInteger(operationTimeoutMs) && operationTimeoutMs >= 50 && operationTimeoutMs <= 10000);
  const bounded = async operation => {
    let timer;
    return Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Item storage deadline exceeded')), operationTimeoutMs);
    })]).finally(() => clearTimeout(timer));
  };
  const verify = createWorkloadClaimsVerifier({ trusts, audiences: ['https://cosmos.azure.com', 'https://cosmos.azure.com/'] });
  return async (req, res) => {
    const send = (status, body) => {
      if (status >= 400) res.explainError?.(body);
      const bytes = Buffer.from(JSON.stringify(body));
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': bytes.length,
        'x-ms-activity-id': randomUUID() }); res.end(bytes);
    };
    const fail = (status, code, message) => send(status, { code, message });
    try {
      const parsed = parseItemRequest(req);
      if (parsed.error) {
        const { status, code, message } = parsed.error;
        return send(status, { code, message });
      }
      const { parts, partition, operation } = parsed;
      const host = String(req.headers.host ?? '').split(':')[0];
      const match = /^([a-z0-9-]{3,44})\.documents\.azure\.com$/i.exec(host);
      if (!match) return fail(404, 'NotFound', 'The account host was not found.');
      let token;
      try { token = /^type=aad&ver=1\.0&sig=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(decodeURIComponent(req.headers.authorization ?? ''))?.[1]; }
      catch { /* Malformed authorization is denied before resource operations. */ }
      if (!req.headers.authorization) return fail(401, 'Unauthorized', 'Authorization is required.');
      const accounts = [...resourceStore.resources.values()].filter(item =>
        lower(item.type) === 'microsoft.documentdb/databaseaccounts' && lower(item.name) === lower(match[1]));
      if (accounts.length !== 1) return fail(accounts.length ? 501 : 404, accounts.length ? 'NotImplemented' : 'NotFound', 'The account could not be uniquely resolved.');
      const account = accounts[0], subscription = /^\/subscriptions\/([^/]+)/i.exec(account.id)?.[1];
      // Both verifiers run on every request. Each accepts only its own credential format.
      const authenticate = async () => {
        const principal = await verify({ authorization: `Bearer ${token ?? ''}`, subscription });
        const keyAccess = accountAccess(req, account, parts);
        return { principal, keyAccess };
      };
      const { principal, keyAccess } = await authenticate();
      if (!keyAccess && !principal) return fail(401, 'Unauthorized', 'The request could not be authenticated.');
      if (keyAccess === 'read' && !['read', 'query'].includes(operation)) {
        return fail(401, 'Unauthorized', 'A read-only account key cannot write.');
      }
      // A private endpoint bypasses the account firewall; public callers meet publicNetworkAccess and the IP rules.
      const privatePath = privateLinkPath(resourceStore, { callerResourceId: networkOriginOf(req), targetResourceId: account.id, groupId: 'Sql', hostname: host }).private;
      if (!privatePath && lower(account.properties?.publicNetworkAccess) === 'disabled') {
        return fail(403, 'Forbidden', 'Request originated from a client IP through public internet. This is blocked by your Cosmos DB account firewall settings.');
      }
      if (!privatePath && (account.properties?.ipRules?.length || account.properties?.isVirtualNetworkFilterEnabled)) {
        return fail(501, 'NotImplemented', 'This account authentication or network configuration is not supported.');
      }
      if (account.properties?.provisioningState && account.properties.provisioningState !== 'Succeeded') {
        return fail(503, 'ServiceUnavailable', 'The account is not ready.');
      }
      if (!itemStore) return fail(503, 'ServiceUnavailable', 'Durable item storage is unavailable.');
      const databaseId = `${account.id}/sqlDatabases/${parts[1]}`;
      const containerId = `${databaseId}/containers/${parts[3]}`;
      const database = resourceStore.resources.get(lower(databaseId));
      const container = resourceStore.resources.get(lower(containerId));
      if (!database || !container) return fail(404, 'NotFound', 'The database or container was not found.');
      const definition = container.properties?.resource?.partitionKey;
      if (definition?.kind !== undefined && definition.kind !== 'Hash' || definition?.paths?.length !== 1 || !/^\/[A-Za-z_][A-Za-z0-9_]*$/.test(definition.paths[0])) {
        return fail(501, 'NotImplemented', 'This item subset requires one top-level hash partition key path.');
      }
      const partitionProperty = definition.paths[0].slice(1);
      const visible = entry => {
        if (!entry?.body) return false;
        const ttl = effectiveTtl(container, entry.body);
        return ttl === null || !Number.isFinite(entry.ts) || now() < entry.ts + ttl * 1000;
      };
      const readEntry = async key => itemStore.readEntry ? itemStore.readEntry(key) : { body: await itemStore.read(key), ts: null };
      const listEntries = async key => itemStore.listPartitionEntries ? itemStore.listPartitionEntries(key)
        : (await itemStore.listPartition(key)).map(body => ({ body, ts: null }));
      const target = lower(`${account.id}/dbs/${parts[1]}/colls/${parts[3]}`);
      const isPermitted = () => {
        if (keyAccess) return keyAccess === 'write' || ['read', 'query'].includes(operation);
        for (const assignment of resourceStore.resources.values()) {
          if (lower(assignment.type) !== 'microsoft.documentdb/databaseaccounts/sqlroleassignments'
            || !lower(assignment.id).startsWith(lower(account.id) + '/sqlroleassignments/')) continue;
          const properties = assignment.properties ?? {};
          if (lower(properties.principalId) !== principal.principal || !effectiveAssignment(assignment) || !isUnconditional(properties)) continue;
          const scope = lower(properties.scope);
          if (!scope || !(target === scope || target.startsWith(scope + '/'))) continue;
          const allowed = ['read', 'query'].includes(operation) ? [roles.reader, roles.writer] : [roles.writer];
          if (allowed.some(role => lower(properties.roleDefinitionId) === lower(`${account.id}/sqlRoleDefinitions/${role}`))) {
            return true;
          }
        }
        return false;
      };
      const configurationSnapshot = JSON.stringify([account.properties, container.properties]);
      if (!isPermitted()) return fail(403, 'Forbidden', 'The workload lacks a supported scoped Cosmos SQL data role.');
      const canCommit = async () => {
        const current = await authenticate();
        if (current.keyAccess !== keyAccess || current.principal?.principal !== principal?.principal
          || current.principal?.tenant !== principal?.tenant) {
          fail(401, 'Unauthorized', 'The credential is no longer valid.');
          return false;
        }
        if (!isPermitted()) {
          fail(403, 'Forbidden', 'The workload data role is no longer valid.');
          return false;
        }
        if (resourceStore.resources.get(lower(account.id)) !== account
          || resourceStore.resources.get(lower(databaseId)) !== database
          || resourceStore.resources.get(lower(containerId)) !== container
          || JSON.stringify([account.properties, container.properties]) !== configurationSnapshot) {
          fail(409, 'Conflict', 'The account or container configuration changed during the request.');
          return false;
        }
        return true;
      };
      const key = { accountId: account.id, database: parts[1], container: parts[3], partition: partition[0], id: parts[5] };
      if (operation === 'read') {
        const entry = await bounded(() => readEntry(key));
        return visible(entry) ? send(200, entry.body) : fail(404, 'NotFound', 'The item was not found in this partition.');
      }
      if (operation === 'delete' || operation === 'deletePartition') {
        if (operation === 'delete') {
          const entry = await bounded(() => readEntry(key));
          if (!visible(entry)) return fail(404, 'NotFound', 'The item was not found in this partition.');
          if (!await canCommit()) return;
          await bounded(() => itemStore.delete(key));
        } else await bounded(() => itemStore.deletePartition({ ...key, id: undefined }));
        res.writeHead(operation === 'delete' ? 204 : 200, { 'x-ms-activity-id': randomUUID(), 'content-length': 0 });
        return res.end();
      }
      if (operation === 'query') {
        const chunks = []; let received = 0;
        for await (const chunk of req) { chunks.push(chunk); received += chunk.length; if (received > 65536) return fail(413, 'RequestEntityTooLarge', 'The query exceeds the supported byte limit.'); }
        let compiled;
        try { compiled = compileQuery(parseBoundedJson(Buffer.concat(chunks).toString('utf8') || '{}', { maxScalars: maxVectorScalars })); }
        catch (error) { return fail(error.status ?? 400, error.status === 501 ? 'NotImplemented' : 'BadRequest', error.message); }
        let rows;
        try {
          const entries = await bounded(() => listEntries({ ...key, id: undefined }));
          rows = runQuery(compiled, entries.filter(visible).map(entry => entry.body), container.properties?.resource ?? {});
        } catch (error) {
          if (error instanceof CosmosQueryError) return fail(error.status, error.status === 501 ? 'NotImplemented' : 'BadRequest', error.message);
          throw error;
        }
        const pageSize = Number(req.headers['x-ms-max-item-count'] ?? 100);
        if (!Number.isSafeInteger(pageSize) || pageSize < 1 && pageSize !== -1 || pageSize > 1000) return fail(400, 'BadRequest', 'x-ms-max-item-count must be -1 or between 1 and 1000.');
        let offset = 0;
        if (req.headers['x-ms-continuation']) {
          try { offset = JSON.parse(Buffer.from(req.headers['x-ms-continuation'], 'base64url').toString('utf8')).offset; } catch {}
          if (!Number.isSafeInteger(offset) || offset < 0) return fail(400, 'BadRequest', 'The continuation token is not valid.');
        }
        const size = pageSize === -1 ? rows.length : pageSize, page = rows.slice(offset, offset + size);
        const more = offset + page.length < rows.length;
        const bytes = Buffer.from(JSON.stringify({ _rid: '', Documents: page, _count: page.length }));
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': bytes.length, 'x-ms-activity-id': randomUUID(),
          'x-ms-item-count': String(page.length),
          ...(more ? { 'x-ms-continuation': Buffer.from(JSON.stringify({ offset: offset + page.length })).toString('base64url') } : {}) });
        return res.end(bytes);
      }
      const chunks = []; let size = 0;
      const bodyTimer = setTimeout(() => req.destroy(new Error('Item body deadline exceeded')), bodyTimeoutMs);
      try {
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 65536) return fail(413, 'RequestEntityTooLarge', 'The item exceeds the supported byte limit.');
          chunks.push(chunk);
        }
      } finally { clearTimeout(bodyTimer); }
      let body;
      try { body = parseBoundedJson(Buffer.concat(chunks).toString('utf8'), { maxScalars: maxVectorScalars }); } catch {}
      if (!body || typeof body !== 'object' || Array.isArray(body) || !simpleId.test(body.id)
        || body[partitionProperty] !== partition[0] || Object.keys(body).some(key => key.startsWith('_'))
        || operation === 'replace' && body.id !== parts[5]) {
        return fail(400, 'BadRequest', `The item ID and ${partitionProperty} must match the requested partition.`);
      }
      if (body.ttl !== undefined && !(Number.isInteger(body.ttl) && (body.ttl > 0 || body.ttl === -1))) {
        return fail(400, 'BadRequest', 'The item ttl must be a positive integer or -1.');
      }
      if (!await canCommit()) return;
      const itemKey = { ...key, id: body.id };
      const needsLookup = operation !== 'create' || Boolean(itemStore.readEntry);
      const existing = needsLookup ? await bounded(() => readEntry(itemKey)) : null;
      if (needsLookup && !await canCommit()) return;
      // Expired items are removed lazily, so a write over one behaves as if it was already purged.
      if (existing?.body && !visible(existing)) {
        await bounded(() => itemStore.delete(itemKey));
        if (!await canCommit()) return;
      }
      const live = visible(existing);
      if (operation === 'replace') {
        if (!live) return fail(404, 'NotFound', 'The item was not found in this partition.');
        return send(200, (await bounded(() => itemStore.upsert(itemKey, body))).body);
      }
      if (operation === 'upsert') {
        const written = await bounded(() => itemStore.upsert(itemKey, body));
        return send(live ? 200 : 201, written.body);
      }
      const created = await bounded(() => itemStore.create(itemKey, body));
      return created.created ? send(201, created.body) : fail(409, 'Conflict', 'The item already exists in this partition.');
    } catch { return fail(503, 'ServiceUnavailable', 'The item operation could not complete.'); }
  };
}
