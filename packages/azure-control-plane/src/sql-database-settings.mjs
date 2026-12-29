const state = value => ['Enabled', 'Disabled'].includes(value);
const integer = (min, max) => value => Number.isInteger(value) && value >= min && value <= max;
const retention = value => typeof value === 'string' && value.trim().length > 0;
const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string');

const text = value => typeof value === 'string';
const flag = value => typeof value === 'boolean';
const auditChecks = { state, storageEndpoint: text, storageAccountAccessKey: text, storageAccountSubscriptionId: text,
  isStorageSecondaryKeyInUse: flag, isAzureMonitorTargetEnabled: flag, isManagedIdentityInUse: flag,
  retentionDays: integer(0, 3285), auditActionsAndGroups: strings, queueDelayMs: Number.isInteger };
const extendedAuditChecks = { ...auditChecks, predicateExpression: text };
export const sqlAudit = {
  'Microsoft.Sql/servers/auditingSettings': auditChecks,
  'Microsoft.Sql/servers/extendedAuditingSettings': extendedAuditChecks,
  'Microsoft.Sql/servers/databases/auditingSettings': auditChecks,
  'Microsoft.Sql/servers/databases/extendedAuditingSettings': extendedAuditChecks,
};

export function validAudit(type, name, body, defer) {
  const values = body?.properties, checks = sqlAudit[type];
  return name === 'default' && Object.keys(body ?? {}).every(key => key === 'properties')
    && (defer?.(values) || (values && Object.hasOwn(values, 'state') && Object.keys(values).every(key =>
      Object.hasOwn(checks, key) && (defer?.(values[key]) || checks[key](values[key])))));
}

export function validVirtualNetworkRule(body, defer) {
  const values = body?.properties;
  if (Object.keys(body ?? {}).some(key => key !== 'properties')) return false;
  if (defer?.(values)) return true;
  const { virtualNetworkSubnetId: id, ignoreMissingVnetServiceEndpoint: ignore = false } = values ?? {};
  return text(id) && (flag(ignore) || defer?.(ignore))
    && Object.keys(values).every(key => key === 'virtualNetworkSubnetId' || key === 'ignoreMissingVnetServiceEndpoint');
}

export const databaseSettings = {
  transparentDataEncryption: { name: 'current', defaults: { state: 'Enabled' }, checks: { state } },
  backupShortTermRetentionPolicies: {
    name: 'default', patch: true, defaults: { retentionDays: 7, diffBackupIntervalInHours: 12 },
    checks: { retentionDays: integer(1, 35), diffBackupIntervalInHours: value => [12, 24].includes(value) },
  },
  backupLongTermRetentionPolicies: {
    name: 'default', patch: true,
    defaults: { weeklyRetention: 'PT0S', monthlyRetention: 'PT0S', yearlyRetention: 'PT0S', weekOfYear: 0 },
    checks: { weeklyRetention: retention, monthlyRetention: retention, yearlyRetention: retention, weekOfYear: integer(0, 52) },
  },
  geoBackupPolicies: { name: 'Default', defaults: { state: 'Enabled' }, checks: { state } },
  securityAlertPolicies: {
    name: 'default', defaults: { state: 'Disabled' },
    checks: { state, disabledAlerts: strings, emailAddresses: strings, emailAccountAdmins: value => typeof value === 'boolean',
      retentionDays: integer(0, 3650), storageEndpoint: value => typeof value === 'string' },
  },
};

export function databaseSetting(route) {
  if (route.providerNamespace !== 'Microsoft.Sql') return;
  const [servers, , databases, , setting, , extra] = route.typePath.split('/');
  if (servers === 'servers' && databases === 'databases' && !extra && Object.hasOwn(databaseSettings, setting)) return setting;
}

export function validDatabaseSettingName(setting, name) {
  return name.toLowerCase() === databaseSettings[setting].name.toLowerCase();
}

export function normalizedSettingProperties(setting, sent) {
  // Policies read a field in any case, so the key is dropped in any case.
  return Object.fromEntries(Object.entries(sent ?? {})
    .filter(([key]) => setting !== 'securityAlertPolicies' || key.toLowerCase() !== 'storageaccountaccesskey'));
}

export function databaseSettingProperties(setting, method, sent, stored, defer) {
  const { defaults, checks } = databaseSettings[setting];
  if (method === 'GET') return stored ?? defaults;
  if (defer?.(sent)) return sent;
  if (!sent || typeof sent !== 'object' || Array.isArray(sent)) return null;
  const properties = normalizedSettingProperties(setting, sent);
  const keys = Object.keys(properties);
  if (!keys.length || !keys.every(key => Object.hasOwn(checks, key) && (defer?.(properties[key]) || checks[key](properties[key])))) return null;
  return method === 'PATCH' ? { ...(stored ?? defaults), ...properties } : properties;
}
