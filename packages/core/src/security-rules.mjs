import { isIP } from 'node:net';

const lower = value => String(value ?? '').toLowerCase();
const faults = (at, property) => (at ? [property] : []);

const reference = /^@Microsoft\.(KeyVault|AppConfiguration)\(.+\)$/i;
const secretValues = [
  /(^|[;,?&\s])(AccountKey|SharedAccessKey|SharedAccessSignature|Password|Pwd|sig)\s*=\s*(?!\{[a-z_ -]+\}|<|\$[{(])[^;,&\s]/i,
  /:\/\/[^/?#\s:@]*:(?!\{[a-z_ -]+\}|<|\$[{(])[^/?#\s@]+@/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];
const ending = '\\d*( (prod|production|dev|development|test|stage|staging|uat|qa|primary|secondary|old|new|\\d+))*$';
const passwordName = new RegExp(`(password|passwd|passphrase|pwd|\\bpass)${ending}`);
const keyName = new RegExp(`(secret|token|credential|\\bpat|\\bkey|(api|access|account|private|shared|master|encryption|secret|signing|subscription|admin)key)s?( base)?${ending}`);
// An empty value, a flag, a small number, a URL, a path or a placeholder.
const harmless = /^(true|false|enabled|disabled|\d{1,3}|https?:\/\/.*|(\/[a-z0-9._-]+)+\/?|[$#<{].*[}>#])?$/i;
const generated = value => !/\s/.test(value) && (value.match(/[a-z0-9+/=~]{12,}/gi) ?? []).some(run => /[a-z]/i.test(run) && /\d/.test(run));
/** A heuristic: a known form of credential, any value of a password, or a generated value under the name of a key, token or secret. */
function looksSecret(name, value) {
  if (typeof value !== 'string' || reference.test(value.trim())) return false;
  if (secretValues.some(pattern => pattern.test(value))) return true;
  if (harmless.test(value.trim())) return false;
  const words = String(name).replace(/([a-z0-9])(?=[A-Z])|([A-Z])(?=[A-Z][a-z])/g, '$1$2 ').replace(/[^a-z0-9]+/gi, ' ').trim().toLowerCase();
  return passwordName.test(words) || keyName.test(words) && !/\b(public|publishable|instrumentation)\b/.test(words) && generated(value);
}

/** The settings, connection strings and container variables of an app as [property, name, value]. */
function appSettings({ type, name, properties }) {
  const list = (items, path) => (items ?? []).map(item => [`${path}[${item?.name}]`, item?.name, item?.value ?? item?.connectionString]);
  const lists = (config, path) => [...list(config?.appSettings, `${path}.appSettings`), ...list(config?.connectionStrings, `${path}.connectionStrings`)];
  if (/^microsoft\.app\//i.test(type)) {
    return ['containers', 'initContainers'].flatMap(kind => (properties.template?.[kind] ?? []).flatMap(container => list(container.env, `properties.template.${kind}[${container.name}].env`)));
  }
  if (!/\/config$/i.test(type)) return lists(properties.siteConfig, 'properties.siteConfig');
  const document = lower(name).split('/').at(-1);
  if (document === 'web') return lists(properties, 'properties');
  return ['appsettings', 'connectionstrings'].includes(document) ? Object.entries(properties).map(([key, value]) => [`properties.${key}`, key, value?.value ?? value]) : [];
}

const managementPorts = [22, 3389, 5985, 5986];
function opensManagement({ properties: rule }) {
  const values = (one, many) => [one, ...(many ?? [])].filter(Boolean).map(lower);
  const sources = values(rule.sourceAddressPrefix, rule.sourceAddressPrefixes);
  const anySource = sources.some(source => ['*', 'any', 'internet'].includes(source) || source.endsWith('/0')) || ['0.0.0.0/1', '128.0.0.0/1'].every(half => sources.includes(half));
  // ICMP, ESP and AH have no ports, so their rules say "*" without opening one.
  return anySource && lower(rule.direction) === 'inbound' && lower(rule.access) === 'allow' && ['*', 'tcp', 'udp'].includes(lower(rule.protocol))
    && values(rule.destinationPortRange, rule.destinationPortRanges).some(range => {
      const [first, last = first] = range.split('-').map(Number);
      return range === '*' || managementPorts.some(port => first <= port && port <= last);
    });
}

const ipv4Number = value => (isIP(String(value)) === 4 ? value.split('.').reduce((number, octet) => number * 256 + Number(octet), 0) : NaN);
// Public addresses lie between 1.0.0.0 and 223.255.255.255. The rule 0.0.0.0 to 0.0.0.0 admits Azure services only.
const coversInternet = ({ startIpAddress, endIpAddress }) => ipv4Number(startIpAddress) <= ipv4Number('1.0.0.0') && ipv4Number(endIpAddress) >= ipv4Number('223.255.255.255');

export const severities = ['low', 'medium', 'high'];

/** Every rule. `check` returns the properties at fault, judged by what Azure does when a property is absent. */
export const securityRules = [
  { id: 'storage.public-blob-access', severity: 'high', types: ['Microsoft.Storage/storageAccounts'],
    fix: 'Set allowBlobPublicAccess to false.',
    check: ({ properties }) => faults(properties.allowBlobPublicAccess === true, 'properties.allowBlobPublicAccess') },
  { id: 'storage.shared-key-access', severity: 'medium', types: ['Microsoft.Storage/storageAccounts'],
    fix: 'Set allowSharedKeyAccess to false and give callers Microsoft Entra roles. Azure allows shared keys when the property is absent.',
    check: ({ properties }) => faults(properties.allowSharedKeyAccess !== false, 'properties.allowSharedKeyAccess') },
  { id: 'storage.minimum-tls', severity: 'medium', types: ['Microsoft.Storage/storageAccounts'],
    fix: 'Set minimumTlsVersion to TLS1_2. Azure accepts older versions when the property is absent.',
    check: ({ properties }) => faults(!['TLS1_2', 'TLS1_3'].includes(properties.minimumTlsVersion), 'properties.minimumTlsVersion') },
  { id: 'key-vault.purge-protection', severity: 'medium', types: ['Microsoft.KeyVault/vaults'],
    fix: 'Set enablePurgeProtection to true. It cannot be turned off again.',
    check: ({ properties }) => faults(properties.enablePurgeProtection !== true, 'properties.enablePurgeProtection') },
  { id: 'key-vault.public-network-access', severity: 'medium', types: ['Microsoft.KeyVault/vaults'],
    fix: 'Set publicNetworkAccess to Disabled, or networkAcls.defaultAction to Deny. Azure admits every network when both are absent.',
    check: ({ properties }) => faults(lower(properties.publicNetworkAccess) !== 'disabled' && lower(properties.networkAcls?.defaultAction) !== 'deny',
      'properties.publicNetworkAccess') },
  { id: 'key-vault.permission-model', severity: 'low', types: ['Microsoft.KeyVault/vaults'],
    fix: 'Set enableRbacAuthorization to true and replace access policies with Azure roles.',
    check: ({ properties }) => faults(properties.enableRbacAuthorization !== true, 'properties.enableRbacAuthorization') },
  { id: 'app-settings.plain-secret', severity: 'high',
    types: ['Microsoft.Web/sites', 'Microsoft.Web/sites/slots', 'Microsoft.Web/sites/config', 'Microsoft.Web/sites/slots/config', 'Microsoft.Web/staticSites/config', 'Microsoft.Web/staticSites/builds/config',
      'Microsoft.App/containerApps', 'Microsoft.App/jobs'],
    fix: 'Keep the value in Key Vault and refer to it: @Microsoft.KeyVault(SecretUri=...) in App Service, secretRef in Container Apps. Replace the exposed secret.',
    check: resource => appSettings(resource).filter(([, name, value]) => looksSecret(name, value)).map(([property]) => property) },
  { id: 'network.open-management-port', severity: 'high', types: ['Microsoft.Network/networkSecurityGroups'],
    fix: 'Limit the source to known addresses, or remove the rule and use Azure Bastion.',
    check: ({ properties }) => (properties.securityRules ?? []).filter(opensManagement).map(rule => `properties.securityRules[${rule.name}]`) },
  { id: 'database.open-firewall', severity: 'high',
    types: ['Microsoft.Sql/servers/firewallRules', 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules', 'Microsoft.DBforMySQL/flexibleServers/firewallRules'],
    fix: 'Limit startIpAddress and endIpAddress to known addresses, or use a private endpoint.',
    check: ({ properties }) => faults(coversInternet(properties), 'properties.endIpAddress') },
];

function check(resource) {
  const finding = ({ id, severity, fix }, property) => ({ ruleId: id, severity, resourceId: resource.id, property, fix });
  try {
    return securityRules.filter(rule => rule.types.some(type => lower(type) === lower(resource.type)))
      .flatMap(rule => rule.check(resource).sort().map(property => finding(rule, property)));
  } catch {
    // Imported state and some container app requests can hold values of the wrong type.
    return [finding({ id: 'resource.not-checked', severity: 'high', fix: 'The rules cannot read these properties. Correct them and deploy the resource again.' }, 'properties')];
  }
}

/** The findings of every rule on the stored resources, by resource ID, then in the order of the rules. Never holds a setting's value. */
export const securityFindings = store => [...store.resources].sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([, resource]) => check(resource));
