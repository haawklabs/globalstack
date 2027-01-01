import { mayOperate } from './role-access.mjs';
import { createWorkloadTokenVerifier } from './workload-token-auth.mjs';

export const searchRoles = {
  service: '7ca78c08-252a-4471-8644-bb5ff32d4ba0',
  writer: '8ebe5a00-799e-43f5-93ac-243d3dce84a7',
  reader: '1407120a-92aa-4202-b7e9-c0e197c71c8f',
};
const lower = value => String(value ?? '').toLowerCase();
const error = (status, code, message) => ({ status, code, message });
export function searchTokenAuthorizer({ store, trusts = [] }) {
  const verify = createWorkloadTokenVerifier({ trusts, audiences: ['https://search.azure.com', 'https://search.azure.com/'] });
  return async ({ req, url, service, indexName, batch = null }) => {
    const id = service.resourceId;
    const sub = /^\/subscriptions\/([^/]+)\/resourceGroups\/[^/]+\/providers\/Microsoft.Search\/searchServices\/[^/]+$/i.exec(id ?? '')?.[1];
    const principal = await verify({ authorization: req.headers.authorization, subscription: sub });
    if (!principal) return error(401, 'Unauthorized', 'The workload token could not be authenticated.');
    const deployed = store?.resources.get(lower(id));
    if (!deployed || !(deployed.properties?.disableLocalAuth === true || deployed.properties?.authOptions?.aadOrApiKey)) {
      return error(501, 'NotImplemented', 'Workload tokens require a deployed Search service with role-based authentication enabled.');
    }
    if (indexName !== null && !/^[a-z0-9][a-z0-9_-]{1,126}[a-z0-9]$/.test(indexName)) {
      return error(501, 'NotImplemented', 'The requested Search index name is outside the supported workload-token subset.');
    }
    const path = url.pathname, method = req.method;
    let operation, operations = null;
    const schemaPath = /^\/indexes\('[^']+'\)$/.test(path);
    const pipelinePath = /^\/(datasources|indexers)\('[^']+'\)(?:\/search\.(run|status))?$/.test(path);
    if (method === 'GET' && ['/indexes', '/datasources', '/indexers'].includes(path)
      || schemaPath && ['GET', 'PUT', 'POST', 'DELETE'].includes(method)
      || pipelinePath && ['GET', 'PUT', 'POST', 'DELETE'].includes(method)) {
      operation = `search.${/^\/(index|datasource|indexer)(?:e?s)\b/.exec(path)[1]}.${{ GET: 'read', DELETE: 'delete' }[method] ?? 'write'}`;
    }
    else if (indexName && method === 'POST' && path.endsWith('/docs/search.index')) {
      operation = 'search.document.batch';
      operations = batch && [...new Set(batch.map(change => `search.document.${change?.['@search.action'] === 'delete' ? 'delete' : 'write'}`))];
    }
    else if (indexName && (method === 'GET' && path.endsWith('/docs/count') || method === 'POST' && /\/docs\/(search|search\.post\.search)$/.test(path))) operation = 'search.document.read';
    else return error(501, 'NotImplemented', 'This Search operation is not implemented for workload tokens.');
    const permitted = mayOperate({ store, principal, scope: indexName ? `${id}/indexes/${indexName}` : id, operations: operations ?? [operation] });
    return permitted ? null : error(403, 'Forbidden', 'The workload does not have a supported role permitting this Search operation.');
  };
}
