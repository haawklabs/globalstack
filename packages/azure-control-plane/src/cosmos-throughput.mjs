import { withoutTrailing } from '../../core/src/trim-run.mjs';
const suffix = '/throughputsettings/default';

export const cosmosThroughputTypes = new Set([
  'Microsoft.DocumentDB/databaseAccounts/tables/throughputSettings',
  'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/throughputSettings',
  'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/throughputSettings',
]);

/**
 * The throughput a SQL database, container or table has of its own, or null. A container created without any has the
 * 400 RU/s Azure assigns, unless it shares the throughput of its database or the account is serverless.
 */
export function ownThroughput(store, resource) {
  const setting = item => item?.properties?.options?.throughput ?? item?.properties?.options?.autoscaleSettings?.maxThroughput ?? null;
  const own = setting(resource);
  const [accountPath, containers] = resource?.id.toLowerCase().match(/^(.*\/databaseaccounts\/[^/]+)\/sqldatabases\/[^/]+(\/containers\/[^/]+)?$/)?.slice(1) ?? [];
  if (!accountPath) return own;
  const capabilities = store.resources.get(accountPath)?.properties?.capabilities;
  if (Array.isArray(capabilities) && capabilities.some(item => typeof item?.name === 'string' && item.name.toLowerCase() === 'enableserverless')) return null;
  if (own !== null || !containers) return own;
  return setting(store.resources.get(resource.id.toLowerCase().split('/').slice(0, -2).join('/'))) === null ? 400 : null;
}

/**
 * Answers a read of `throughputSettings/default` under a Cosmos DB SQL database, container or table, or returns null
 * for any other request.
 */
export function cosmosThroughputResponse({ store, method, pathname }) {
  const path = withoutTrailing(pathname, '/');
  if (method !== 'GET' || !path.toLowerCase().endsWith(suffix)) return null;
  const parentId = path.slice(0, -suffix.length);
  const match = parentId.match(/\/providers\/Microsoft\.DocumentDB\/databaseAccounts\/[^/]+\/(?:tables\/[^/]+|sqlDatabases\/[^/]+(?:\/containers\/[^/]+)?)$/i);
  if (!match) return null;
  const parent = store.resources.get(parentId.toLowerCase());
  const options = parent?.properties?.options ?? {};
  const throughput = ownThroughput(store, parent);
  if (throughput === null) {
    return { status: 404, body: { code: 'NotFound',
      message: 'Entity with the specified id does not exist in the system. More info: https://aka.ms/cosmosdb-tsg-not-found' } };
  }
  return { status: 200, body: { id: `${parent.id}/throughputSettings/default`, name: 'default', type: `${parent.type}/throughputSettings`,
    properties: { resource: { throughput, minimumThroughput: '400',
      ...(options.autoscaleSettings ? { autoscaleSettings: { maxThroughput: options.autoscaleSettings.maxThroughput } } : {}) } } } };
}
