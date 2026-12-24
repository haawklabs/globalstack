// First-level storageAccounts.properties keys from Microsoft's ARM schemas.
// https://github.com/Azure/azure-resource-manager-schemas/tree/cb1973c9871e83bbde092846e6cd9e8793d2aaf4/schemas
// Only exact published versions participate. A missing schema gives no diagnostic.
const fields = new Map();
let current = new Set();
function version(date, added = [], removed = []) {
  current = new Set(current);
  for (const key of removed) current.delete(key.toLowerCase());
  for (const key of added) current.add(key.toLowerCase());
  fields.set(date, current);
}

version('2015-05-01-preview', ['accountType']);
version('2015-06-15');
version('2016-01-01', ['accessTier', 'customDomain', 'encryption'], ['accountType']);
version('2016-05-01');
version('2016-12-01', ['supportsHttpsTrafficOnly']);
version('2017-06-01', ['networkAcls']);
version('2017-10-01');
version('2018-02-01', ['isHnsEnabled']);
version('2018-03-01-preview');
version('2018-07-01', ['azureFilesAadIntegration']);
version('2018-11-01');
version('2019-04-01', ['allowBlobPublicAccess', 'allowSharedKeyAccess', 'azureFilesIdentityBasedAuthentication', 'largeFileSharesState', 'minimumTlsVersion'], ['azureFilesAadIntegration']);
version('2019-06-01', ['routingPreference']);
version('2020-08-01-preview');
version('2021-01-01', ['isNfsV3Enabled']);
version('2021-02-01', ['keyPolicy', 'sasPolicy']);
version('2021-04-01', ['allowCrossTenantReplication']);
version('2021-06-01', ['defaultToOAuthAuthentication', 'immutableStorageWithVersioning', 'publicNetworkAccess']);
version('2021-08-01', ['allowedCopyScope', 'isLocalUserEnabled', 'isSftpEnabled']);
version('2021-09-01', ['dnsEndpointType']);
version('2022-05-01');
version('2022-09-01');
version('2023-01-01');
version('2023-04-01');
version('2023-05-01', ['enableExtendedGroups']);
version('2024-01-01');
version('2025-01-01', ['dualStackEndpointPreference']);
version('2025-06-01', ['geoPriorityReplicationStatus']);
version('2025-08-01', ['allowSharedKeyAccessForServices', 'dataCollaborationPolicyProperties']);
version('2026-04-01');
version('2026-06-01', ['allowCrossTenantDelegationSas']);
version('2026-09-01', ['turboTier']);

// Report positions so arbitrary client names and values never enter HTTP headers.
export function unknownStorageProperties(apiVersion, properties) {
  const known = fields.get(apiVersion);
  if (!known || !properties || typeof properties !== 'object' || Array.isArray(properties)) return [];
  const unknown = [];
  for (const [index, name] of Object.keys(properties).entries()) {
    if (!known.has(name.toLowerCase())) unknown.push(index);
    if (unknown.length === 16) break;
  }
  return unknown;
}
