// A missing server can take precedence over a missing nested database or
// an unsupported child operation. Only apply this to observed read shapes.
const versionsByType = new Map();
function register(parent, children, versions) {
  const supported = new Set(versions);
  for (const child of children) versionsByType.set(parent + '/' + child, supported);
}

register('microsoft.sql/servers', ['databases/restorepoints'], ['2021-11-01', '2023-08-01', '2025-01-01']);
register('microsoft.dbforpostgresql/flexibleservers', ['configurations', 'firewallrules', 'backups'],
  ['2024-08-01', '2025-08-01', '2026-10-01']);
register('microsoft.documentdb/databaseaccounts', ['sqldatabases', 'mongodbdatabases', 'cassandrakeyspaces', 'gremlindatabases', 'tables'],
  ['2024-05-15', '2025-04-15', '2026-03-15']);

export function missingDatabaseParent(store, route, resourceType, apiVersion) {
  if (!versionsByType.get(resourceType.toLowerCase())?.has(apiVersion)) return null;
  const { subscriptionId, resourceGroupName, providerNamespace } = route;
  if (!store.getResourceGroup(subscriptionId, resourceGroupName)) {
    return { code: 'ResourceGroupNotFound', message: `Resource group '${resourceGroupName}' could not be found.` };
  }
  const typePath = route.typePath.split('/').slice(0, 2).join('/');
  if (store.hasResource({ ...route, typePath })) return null;
  return { code: 'ResourceNotFound',
    message: `The Resource '${providerNamespace}/${typePath}' under resource group '${resourceGroupName}' was not found.` };
}
