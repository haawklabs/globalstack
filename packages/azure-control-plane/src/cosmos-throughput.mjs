import { withoutTrailing } from '../../core/src/trim-run.mjs';
const suffix = '/throughputsettings/default';

/**
 * Answers a read of `throughputSettings/default` under a Cosmos DB SQL database, container or table, or returns null
 * for any other request. A database has throughput only when it was created with some; a container without
 * its own setting reports the 400 RU/s Azure assigns.
 */
export function cosmosThroughputResponse({ store, method, pathname }) {
  const path = withoutTrailing(pathname, '/');
  if (method !== 'GET' || !path.toLowerCase().endsWith(suffix)) return null;
  const parentId = path.slice(0, -suffix.length);
  const match = parentId.match(/\/providers\/Microsoft\.DocumentDB\/databaseAccounts\/[^/]+\/(?:tables\/[^/]+|sqlDatabases\/[^/]+(\/containers\/[^/]+)?)$/i);
  if (!match) return null;
  const parent = store.resources.get(parentId.toLowerCase());
  const options = parent?.properties?.options ?? {};
  const throughput = options.throughput ?? options.autoscaleSettings?.maxThroughput ?? (parent && match[1] ? 400 : null);
  if (throughput === null) {
    return { status: 404, body: { code: 'NotFound',
      message: 'Entity with the specified id does not exist in the system. More info: https://aka.ms/cosmosdb-tsg-not-found' } };
  }
  return { status: 200, body: { id: `${parent.id}/throughputSettings/default`, name: 'default', type: `${parent.type}/throughputSettings`,
    properties: { resource: { throughput, minimumThroughput: '400',
      ...(options.autoscaleSettings ? { autoscaleSettings: { maxThroughput: options.autoscaleSettings.maxThroughput } } : {}) } } } };
}
