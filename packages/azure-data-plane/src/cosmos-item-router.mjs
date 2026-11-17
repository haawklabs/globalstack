import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createWorkloadClaimsVerifier } from './workload-token-auth.mjs';

const lower = value => String(value ?? '').toLowerCase();
const simpleId = /^[a-zA-Z0-9_-]{1,128}$/;
const roles = { reader: '00000000-0000-0000-0000-000000000001', writer: '00000000-0000-0000-0000-000000000002' };


function parseItemRequest(req) {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean);
  if (url.search || parts[0] !== 'dbs' || parts[2] !== 'colls' || parts[4] !== 'docs'
    || ![5, 6].includes(parts.length) || !parts.filter((_, i) => [1, 3, 5].includes(i)).every(value => simpleId.test(value))
    || !(req.method === 'POST' && parts.length === 5 || req.method === 'GET' && parts.length === 6)
    || req.headers['x-ms-documentdb-isquery'] || req.headers['x-ms-documentdb-is-upsert']) {
    return { error: { status: 501, code: 'NotImplemented', message: 'Only item creation and partition point reads are supported.' } };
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
  return Object.freeze({ parts: Object.freeze(parts), partition: Object.freeze(partition),
    operation: req.method === 'POST' ? 'create' : 'read' });
}

// Bounded item operations backed by explicit trust, deployed Cosmos SQL roles,
// and a durable store. The older isolated protocol fixture is not used here.
export function createCosmosItemHandler({ resourceStore, itemStore, trusts = [], bodyTimeoutMs = 10000, operationTimeoutMs = 10000 }) {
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
      if (!token) return fail(401, 'Unauthorized', 'A supported workload token is required.');
      const accounts = [...resourceStore.resources.values()].filter(item =>
        lower(item.type) === 'microsoft.documentdb/databaseaccounts' && lower(item.name) === lower(match[1]));
      if (accounts.length !== 1) return fail(accounts.length ? 501 : 404, accounts.length ? 'NotImplemented' : 'NotFound', 'The account could not be uniquely resolved.');
      const account = accounts[0], subscription = /^\/subscriptions\/([^/]+)/i.exec(account.id)?.[1];
      const principal = await verify({ authorization: `Bearer ${token}`, subscription });
      if (!principal) return fail(401, 'Unauthorized', 'The workload token could not be authenticated.');
      if (account.properties?.disableLocalAuth !== true || lower(account.properties?.publicNetworkAccess) === 'disabled'
        || account.properties?.ipRules?.length || account.properties?.isVirtualNetworkFilterEnabled) {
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
      if (definition?.kind !== 'Hash' || JSON.stringify(definition.paths) !== '["/tenantId"]') {
        return fail(501, 'NotImplemented', 'This item subset requires the tenantId partition path.');
      }
      const target = lower(`${account.id}/dbs/${parts[1]}/colls/${parts[3]}`);
      const isPermitted = () => {
      for (const assignment of resourceStore.resources.values()) {
        if (lower(assignment.type) !== 'microsoft.documentdb/databaseaccounts/sqlroleassignments'
          || !lower(assignment.id).startsWith(lower(account.id) + '/sqlroleassignments/')) continue;
        const properties = assignment.properties ?? {};
        if (lower(properties.principalId) !== principal.principal || properties.condition || properties.conditionVersion) continue;
        const scope = lower(properties.scope);
        if (!scope || !(target === scope || target.startsWith(scope + '/'))) continue;
        const allowed = operation === 'create' ? [roles.writer] : [roles.reader, roles.writer];
        if (allowed.some(role => lower(properties.roleDefinitionId) === lower(`${account.id}/sqlRoleDefinitions/${role}`))) {
          return true;
        }
      }
      return false;
      };
      const configurationSnapshot = JSON.stringify([account.properties, container.properties]);
      if (!isPermitted()) return fail(403, 'Forbidden', 'The workload lacks a supported scoped Cosmos SQL data role.');
      const key = { accountId: account.id, database: parts[1], container: parts[3], partition: partition[0], id: parts[5] };
      if (operation === 'read') {
        const body = await bounded(() => itemStore.read(key));
        return body ? send(200, body) : fail(404, 'NotFound', 'The item was not found in this partition.');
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
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      if (!body || typeof body !== 'object' || Array.isArray(body) || !simpleId.test(body.id)
        || body.tenantId !== partition[0] || Object.keys(body).some(key => key.startsWith('_'))) {
        return fail(400, 'BadRequest', 'The item ID and tenantId must match the requested partition.');
      }
      if (!await verify({ authorization: `Bearer ${token}`, subscription })) {
        return fail(401, 'Unauthorized', 'The workload token is no longer valid.');
      }
      if (!isPermitted()) return fail(403, 'Forbidden', 'The workload data role is no longer valid.');
      if (resourceStore.resources.get(lower(account.id)) !== account
        || resourceStore.resources.get(lower(databaseId)) !== database
        || resourceStore.resources.get(lower(containerId)) !== container
        || JSON.stringify([account.properties, container.properties]) !== configurationSnapshot) {
        return fail(409, 'Conflict', 'The account or container configuration changed during the request.');
      }
      const created = await bounded(() => itemStore.create({ ...key, id: body.id }, body));
      return created.created ? send(201, created.body) : fail(409, 'Conflict', 'The item already exists in this partition.');
    } catch { return fail(503, 'ServiceUnavailable', 'The item operation could not complete.'); }
  };
}
