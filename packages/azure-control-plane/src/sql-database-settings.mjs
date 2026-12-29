const state = value => ['Enabled', 'Disabled'].includes(value);
const integer = (min, max) => value => Number.isInteger(value) && value >= min && value <= max;
const retention = value => typeof value === 'string' && value.trim().length > 0;
const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string');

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

export function databaseSettingProperties(setting, method, sent, stored) {
  const { defaults, checks } = databaseSettings[setting];
  if (method === 'GET') return stored ?? defaults;
  if (!sent || typeof sent !== 'object' || Array.isArray(sent)) return null;
  const properties = { ...sent };
  if (setting === 'securityAlertPolicies') delete properties.storageAccountAccessKey;
  const keys = Object.keys(properties);
  if (!keys.length || !keys.every(key => Object.hasOwn(checks, key) && checks[key](properties[key]))) return null;
  return method === 'PATCH' ? { ...(stored ?? defaults), ...properties } : properties;
}
