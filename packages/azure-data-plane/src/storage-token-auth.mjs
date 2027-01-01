import { mayOperate } from './role-access.mjs';
import { createWorkloadTokenVerifier } from './workload-token-auth.mjs';

const lower = value => typeof value === 'string' ? value.toLowerCase() : '';
export const blobDataRoles = Object.freeze({
  reader: '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1',
  contributor: 'ba92f5b4-2d11-453d-a403-e96b0029c9fe',
  owner: 'b7e6dc6d-f1e8-4753-8033-0f276bb0955b',
});
export const queueDataContributor = '974c5e8b-45b9-4653-ba55-5f855dd0fb88';
export const tableDataContributor = '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3';
const denied = () => ({ ok: false, status: 403, code: 'AuthorizationPermissionMismatch', message: 'This request is not authorized to perform this operation using this permission.' });
const invalid = () => ({ ok: false, status: 401, code: 'InvalidAuthenticationInfo', message: 'The authentication information is not valid.' });

const verb = (method, read, write) => (['GET', 'HEAD'].includes(method) ? read : method === 'DELETE' ? 'delete' : write);

export function tableRequestOperation(req, url) {
  const { method } = req;
  const path = url.pathname.replace(/^\/+/, '').replace(/^Tables\(\)$/, 'Tables');
  const comp = url.searchParams.get('comp'), acl = comp === 'acl';
  let decodedPath;
  try { decodedPath = decodeURIComponent(path); }
  catch { return { operation: null, acl, invalid: true }; }
  const table = /^Tables\('([a-zA-Z][a-zA-Z0-9]{2,62})'\)$/.exec(path);
  const entity = /^([^()]+)\(PartitionKey='((?:[^']|'')*)',RowKey='((?:[^']|'')*)'\)$/.exec(path);
  const collection = /^([a-zA-Z][a-zA-Z0-9]{2,62})(?:\(\))?$/.exec(path);
  let operation = null;
  if (comp === 'acl') operation = method === 'GET' ? 'table.acl.read' : method === 'PUT' ? 'table.acl.write' : null;
  else if (comp === 'properties' && method === 'GET' && !path && url.searchParams.get('restype') === 'service') operation = 'table.service.read';
  else if (!comp) {
    if (method === 'POST' && path === '$batch') operation = 'table.batch';
    else if (method === 'GET' && (path === 'Tables' || table)) operation = 'table.read';
    else if (method === 'POST' && path === 'Tables') operation = 'table.write';
    else if (method === 'DELETE' && table) operation = 'table.delete';
    else if (method === 'GET' && (collection || entity)
      || method === 'POST' && path && /^[a-z][a-z0-9]{2,62}$/.test(lower(decodedPath))
      || entity && ['PUT', 'MERGE', 'PATCH', 'DELETE'].includes(method)) operation = tableEntityOperation(method, req.headers);
  }
  return { operation, path, table, entity: entity?.slice(1).map(value => decodeURIComponent(value).replaceAll("''", "'")), acl, collection, decodedPath };
}
const tableEntityOperation = (method, headers) => `table.entity.${method === 'POST' ? 'insert' : verb(method, 'read', headers['if-match'] ? 'update' : 'upsert')}`;

// Only operator-pinned public keys are trusted. Token headers cannot select a
// remote key server, and the emulator never needs the issuer's signing key.
export function storageTokenAuthorizer({ store, trusts = [] } = {}) {
  const verify = createWorkloadTokenVerifier({ trusts, audiences: ['https://storage.azure.com', 'https://storage.azure.com/'] });
  return async ({ req, url, account, containerName, containerRequest, service = 'blob', tableRequest }) => {
    const subscription = /^\/subscriptions\/([^/]+)\//i.exec(account.resourceId ?? '')?.[1];
    const principal = await verify({ authorization: req.headers.authorization, subscription });
    if (!principal) return invalid();
    // Bound authorization to implemented operations. Future operations need an
    // explicit permission mapping before they can use this token path.
    const comp = url.searchParams.get('comp');
    const read = ['GET', 'HEAD'].includes(req.method);
    let supported = containerRequest
      ? read && [null, 'metadata', 'list'].includes(comp) || ['PUT', 'DELETE'].includes(req.method) && [null, 'metadata', 'lease'].includes(comp)
      : read && [null, 'metadata'].includes(comp) || ['PUT', 'DELETE'].includes(req.method) && [null, 'metadata', 'lease'].includes(comp)
        || req.method === 'PUT' && ['block', 'blocklist'].includes(comp);
    let scope = `${account.resourceId}/blobServices/default/containers/${containerName}`;
    let operation = containerRequest ? comp === 'list' ? 'blob.read' : `blob.container.${verb(req.method, 'read', 'write')}`
      : req.method === 'DELETE' && url.searchParams.has('versionid') ? 'blob.version.delete' : `blob.${verb(req.method, 'read', 'write')}`;
    // The Blob service properties need management permissions that no Blob data role has. The Functions blob trigger sets
    // them to turn on write logging, so its identity needs a role such as Storage Account Contributor too.
    const serviceProperties = service === 'blob' && !containerName && url.searchParams.get('restype') === 'service' && comp === 'properties';
    if (serviceProperties) {
      supported = ['GET', 'PUT'].includes(req.method);
      scope = `${account.resourceId}/blobServices/default`;
      operation = read ? 'blob.service.read' : 'blob.service.write';
    } else if (service === 'queue') {
      let segments;
      try { segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); }
      catch { return { ok: false, status: 400, code: 'InvalidUri', message: 'The requested URI contains invalid percent-encoding.' }; }
      const [queue, messages] = segments;
      supported = segments.length === 1 && ((!comp && ['PUT', 'DELETE'].includes(req.method))
        || comp === 'metadata' && ['GET', 'HEAD', 'PUT'].includes(req.method))
        || !comp && messages === 'messages' && (segments.length === 2 && ['GET', 'POST', 'DELETE'].includes(req.method)
          || segments.length === 3 && ['PUT', 'DELETE'].includes(req.method));
      scope = `${account.resourceId}/queueServices/default/queues/${queue}`;
      operation = !messages ? `queue.${verb(req.method, 'read', 'write')}`
        : req.method === 'GET' ? url.searchParams.get('peekonly') === 'true' ? 'queue.message.peek' : 'queue.message.get'
          : segments.length === 3 ? `queue.message.${verb(req.method, null, 'update')}` : req.method === 'POST' ? 'queue.message.add' : 'queue.message.clear';
    } else if (service === 'table') {
      // Collection creation and batches can name tables in their bodies, so a grant on the account or service is needed.
      scope = `${account.resourceId}/tableServices/default`;
      const table = tableRequest ?? tableRequestOperation(req, url);
      if (table.invalid) return { ok: false, status: 400, code: 'InvalidUri', message: 'The requested URI contains invalid percent-encoding.' };
      if (table.acl) return denied();
      operation = table.operation;
      supported = Boolean(operation);
    } else if (service !== 'blob') supported = false;
    if ((service === 'blob' && !containerName && !serviceProperties) || !supported) return { ok: false, status: 501, code: 'NotImplemented', message: `Token authorization for this ${service} operation is not implemented.` };
    const permits = operations => mayOperate({ store, principal, scope, operations });
    if (operation === 'table.batch') {
      if (!permits(['table.batch'])) return denied();
      return { ok: true, batch: changes => (permits([...new Set(changes.map(({ method, headers }) => tableEntityOperation(method, headers)))]) ? { ok: true } : denied()) };
    }
    // Whether Put Blob writes a new blob is known only when its body is read, so the handler asks again right before the write.
    if (service === 'blob' && !containerRequest && req.method === 'PUT' && !comp && !serviceProperties) {
      return permits(['blob.create']) ? { ok: true, write: exists => (permits([exists ? 'blob.write' : 'blob.create']) ? { ok: true } : denied()) } : denied();
    }
    if (permits([operation])) return { ok: true };
    return denied();
  };
}
