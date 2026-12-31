import { isDeepStrictEqual } from 'node:util';
import { staticSiteSkus } from '../../core/src/static-web-apps.mjs';
import { cognitiveAccountKinds } from '../../core/src/cognitive-models.mjs';
import { envelopedError } from './provider-validation-support.mjs';

// Clients send an empty text for a setting they leave open.
const access = ['', 'Enabled', 'Disabled'], perimeterAccess = [...access, 'SecuredByPerimeter'];
const tls = ['', '1.0', '1.1', '1.2'], tls13 = [...tls, '1.3'];
const longText = /^.{1,100}$/s;
const ruleSets = 'properties.managedRules.managedRuleSets.*.';
const managementUnits = { consumption: { min: 0, max: 0 }, developer: { min: 1, max: 1 }, basic: { min: 1, max: 2 }, standard: { min: 1, max: 4 },
  premium: { min: 1 }, basicv2: { min: 1, max: 10 }, standardv2: { min: 1, max: 10 }, premiumv2: { min: 1, max: 30 } };
const gatewayRuleSets = { owasp: ['2.2.9', '3.0', '3.1', '3.2'], microsoft_defaultruleset: ['2.1', '2.2'],
  microsoft_botmanagerruleset: ['0.1', '1.0', '1.1'], microsoft_httpddosruleset: ['1.0'] };

// The recorded API version, 2025-05-01. A later one adds serverless.
export const searchTiers = ['free', 'basic', 'standard', 'standard2', 'standard3', 'storage_optimized_l1', 'storage_optimized_l2'];
export const diskSkuTiers = { Standard_LRS: 'Standard', Premium_LRS: 'Premium', StandardSSD_LRS: 'StandardSSD', UltraSSD_LRS: 'Ultra', Premium_ZRS: 'Premium',
  StandardSSD_ZRS: 'StandardSSD', PremiumV2_LRS: 'PremiumV2' };
// The editions of azure/templates/microsoft.sql/2014-04-01/servers/databases. Azure also returns them as SKU names.
const sqlEditions = ['Basic', 'Business', 'BusinessCritical', 'DataWarehouse', 'Free', 'GeneralPurpose', 'Hyperscale', 'Premium', 'PremiumRS', 'Standard',
  'Stretch', 'System', 'System2', 'Web'];
// The objectives of the same page, and the vCore names of sql/t-sql/statements/create-database-transact-sql with or without a size.
// New sizes and hardware appear without notice, so this is a pattern.
const sqlObjective = /^(?:ElasticPool|System\dL?|(?:S|P|PRS)\d{1,2}|D[SW]\d{3,5}c?|(?:GP|BC|HS)(?:_[A-Z0-9]+)+)$/i;

/**
 * Settings that Microsoft documents as a closed list or range: type, path (`*` is each list item), allowed values, and error code.
 * Allowed values are texts in any case, ranges, and patterns, or a function of the object that holds the field and of the body.
 * The lists are those of learn.microsoft.com/azure/templates unless a comment names another page.
 * Azure's answer to such a value is recorded only for Redis, Event Grid, Application Gateway, both flexible servers, the Cosmos DB
 * account and Synapse. The error codes of the other types and most messages are approximations.
 */
export const documentedValues = [
  ['Microsoft.Storage/storageAccounts', 'properties.publicNetworkAccess', perimeterAccess, 'InvalidValuesForRequestParameters'],
  ['Microsoft.Storage/storageAccounts', 'properties.minimumTlsVersion', ['', 'TLS1_0', 'TLS1_1', 'TLS1_2', 'TLS1_3'], 'InvalidValuesForRequestParameters'],
  ['Microsoft.Storage/storageAccounts/blobServices/containers', 'properties.publicAccess', ['', 'None', 'Blob', 'Container'], 'InvalidValuesForRequestParameters'],
  ['Microsoft.Cache/redis', 'properties.publicNetworkAccess', access, 'InvalidRequestBody'],
  ['Microsoft.Cache/redis', 'properties.minimumTlsVersion', tls, 'InvalidRequestBody'],
  ['Microsoft.EventGrid/topics', 'properties.publicNetworkAccess', perimeterAccess, 'InvalidRequest'],
  ['Microsoft.EventGrid/topics', 'properties.minimumTlsVersionAllowed', tls, 'InvalidRequest'],
  ['Microsoft.EventHub/namespaces', 'properties.publicNetworkAccess', perimeterAccess, 'BadRequest'],
  ['Microsoft.EventHub/namespaces', 'properties.minimumTlsVersion', tls13, 'BadRequest'],
  ['Microsoft.ServiceBus/namespaces', 'properties.publicNetworkAccess', perimeterAccess, 'BadRequest'],
  ['Microsoft.ServiceBus/namespaces', 'properties.minimumTlsVersion', tls13, 'BadRequest'],
  ['Microsoft.DocumentDB/databaseAccounts', 'properties.publicNetworkAccess', perimeterAccess, 'BadRequest'],
  ['Microsoft.DocumentDB/databaseAccounts', 'properties.minimalTlsVersion', ['', 'Tls', 'Tls11', 'Tls12'], 'BadRequest'],
  // azure/cosmos-db/request-units, concepts-limits and provision-throughput-autoscale
  ...['sqlDatabases', 'sqlDatabases/containers', 'tables'].flatMap(child => [['', 'options'], ['/throughputSettings', 'resource']].flatMap(([setting, holder]) => [
    [`Microsoft.DocumentDB/databaseAccounts/${child}${setting}`, `properties.${holder}.throughput`, { min: 400, step: 100 }, 'BadRequest'],
    [`Microsoft.DocumentDB/databaseAccounts/${child}${setting}`, `properties.${holder}.autoscaleSettings.maxThroughput`, { min: 1000, step: 1000 }, 'BadRequest'],
  ])),
  ['Microsoft.Sql/servers', 'properties.publicNetworkAccess', perimeterAccess, 'InvalidRequestContent'],
  ['Microsoft.Sql/servers', 'properties.minimalTlsVersion', ['None', ...tls13], 'InvalidRequestContent'],
  ['Microsoft.Sql/servers/databases', 'sku.name', [...sqlEditions, sqlObjective], 'InvalidRequestContent'],
  ['Microsoft.Sql/servers/databases', 'sku.tier', ['', ...sqlEditions], 'InvalidRequestContent'],
  // azure/azure-monitor/logs/cost-logs: 7 days on the Free tier, 30 to 730 on the others.
  ['Microsoft.OperationalInsights/workspaces', 'properties.retentionInDays', ({ sku }) => [...(/^free$/i.test(sku?.name) ? ['7'] : []), { min: 30, max: 730 }], 'InvalidRequestContent'],
  ['Microsoft.OperationalInsights/workspaces', 'properties.publicNetworkAccessForIngestion', perimeterAccess, 'InvalidRequestContent'],
  ['Microsoft.OperationalInsights/workspaces', 'properties.publicNetworkAccessForQuery', perimeterAccess, 'InvalidRequestContent'],
  ['Microsoft.Insights/components', 'properties.publicNetworkAccessForIngestion', access, 'InvalidRequestContent'],
  ['Microsoft.Insights/components', 'properties.publicNetworkAccessForQuery', access, 'InvalidRequestContent'],
  // azure/postgresql/configure-maintain/concepts-supported-versions and quickstart-create-server
  ['Microsoft.DBforPostgreSQL/flexibleServers', 'properties.version', ['11', '12', '13', '14', '15', '16', '17', '18', '19'], 'InvalidParameterValue'],
  ['Microsoft.DBforPostgreSQL/flexibleServers', 'properties.administratorLogin', /^(?!pg_).{1,63}$/is, 'InvalidParameterValue'],
  ['Microsoft.DBforPostgreSQL/flexibleServers', 'properties.network.publicNetworkAccess', access, 'InvalidParameterValue'],
  // The template page and azure/mysql/concepts-version-policy, which adds 9.5, and azure/mysql/flexible-server/quickstart-create-server-portal
  ['Microsoft.DBforMySQL/flexibleServers', 'properties.version', ['5.7', '5.7.44', '8.0.21', '8.4', '9.5'], 'InvalidParameterValue'],
  ['Microsoft.DBforMySQL/flexibleServers', 'properties.administratorLogin', /^(?!(?:azure_superuser|admin|administrator|root|guest|sa|public)$).{1,32}$/is, 'InvalidParameterValue'],
  ['Microsoft.DBforMySQL/flexibleServers', 'properties.network.publicNetworkAccess', access, 'InvalidParameterValue'],
  // azure/application-gateway/application-gateway-autoscaling-zone-redundant. With autoscaling the capacity has no use.
  ['Microsoft.Network/applicationGateways', 'properties.sku.capacity', (_, { properties }) => (properties.autoscaleConfiguration ? null : { min: 1, max: 125 }), 'InvalidRequestFormat'],
  ['Microsoft.Network/applicationGateways', 'properties.backendHttpSettingsCollection.*.properties.cookieBasedAffinity', ['Enabled', 'Disabled'], 'InvalidRequestFormat'],
  ['Microsoft.Network/applicationGateways', 'properties.requestRoutingRules.*.properties.priority', { min: 1, max: 20000 }, 'InvalidRequestFormat'],
  // azure/web-application-firewall/ruleset-support-policy and the CLI reference of waf-policy managed-rule
  ['Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies', `${ruleSets}ruleSetType`, Object.keys(gatewayRuleSets), 'InvalidRequestFormat'],
  ['Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies', `${ruleSets}ruleSetVersion`, ({ ruleSetType }) => gatewayRuleSets[String(ruleSetType).toLowerCase()], 'InvalidRequestFormat'],
  ['Microsoft.Network/FrontDoorWebApplicationFirewallPolicies', `${ruleSets}ruleSetType`,
    ['DefaultRuleSet', 'Microsoft_DefaultRuleSet', 'Microsoft_BotManagerRuleSet', 'Microsoft_HTTPDDoSRuleSet', 'BotProtection'], 'InvalidRequestFormat'],
  // azure/api-management/api-management-features. Premium can be raised on request.
  ['Microsoft.ApiManagement/service', 'sku.capacity', ({ name }) => managementUnits[String(name).toLowerCase()], 'InvalidParameters'],
  ['Microsoft.ApiManagement/service', 'properties.publisherEmail', longText, 'InvalidParameters'],
  ['Microsoft.ApiManagement/service', 'properties.publisherName', longText, 'InvalidParameters'],
  ['Microsoft.ApiManagement/service', 'properties.publicNetworkAccess', access, 'InvalidParameters'],
  // azure/dns/dns-zones-records and dns-faq: a TTL of at least 1.
  ['Microsoft.Network/dnsZones/CAA', 'properties.CAARecords.*.flags', { min: 0, max: 255 }, 'InvalidCaaRecord'],
  ...['A', 'AAAA', 'CAA', 'CNAME', 'MX', 'NS', 'PTR', 'SOA', 'SRV', 'TXT']
    .map(type => [`Microsoft.Network/dnsZones/${type}`, 'properties.TTL', { min: 1, max: 2147483647 }, 'InvalidTtl']),
  ...['', '/slots'].flatMap(slot => [
    [`Microsoft.Web/sites${slot}`, 'properties.publicNetworkAccess', access, 'InvalidRequestContent'],
    [`Microsoft.Web/sites${slot}`, 'properties.siteConfig.minTlsVersion', tls13, 'InvalidRequestContent'],
    [`Microsoft.Web/sites${slot}`, 'properties.siteConfig.scmMinTlsVersion', tls13, 'InvalidRequestContent'],
  ]),
  ['Microsoft.Search/searchServices', 'properties.publicNetworkAccess', perimeterAccess, 'InvalidRequestContent'],
  ['Microsoft.Search/searchServices', 'sku.name', [...searchTiers, 'serverless'], 'InvalidSkuName'],
  // The page has no list, only "typically a letter+number code".
  ['Microsoft.CognitiveServices/accounts', 'sku.name', /^[A-Z]{1,3}\d{0,3}$/i, 'InvalidSkuId'],
  // The kinds that GlobalStack serves, not all of Azure.
  ['Microsoft.CognitiveServices/accounts', 'kind', [...cognitiveAccountKinds], 'InvalidResourceProperties'],
  ['Microsoft.CognitiveServices/accounts', 'properties.publicNetworkAccess', perimeterAccess, 'InvalidResourceProperties'],
  ...['Microsoft.DataFactory/factories', 'Microsoft.Devices/IotHubs', 'Microsoft.App/managedEnvironments', 'Microsoft.DigitalTwins/digitalTwinsInstances']
    .map(type => [type, 'properties.publicNetworkAccess', access, 'InvalidRequestContent']),
  // GEN2 is on the page of version 2025-08-01-preview only.
  ['Microsoft.Devices/IotHubs', 'sku.name', ['B1', 'B2', 'B3', 'F1', 'S1', 'S2', 'S3', 'GEN2'], 'InvalidRequestContent'],
  ['Microsoft.DurableTask/schedulers', 'properties.sku.name', ['Consumption', 'Dedicated'], 'InvalidRequestContent'],
  ['Microsoft.Compute/disks', 'sku.name', Object.keys(diskSkuTiers), 'InvalidParameter'],
  // The page says that more sizes can follow, so only the families are fixed.
  ['Microsoft.Cache/redisEnterprise', 'sku.name', /^(?:Balanced_B|MemoryOptimized_M|ComputeOptimized_X|FlashOptimized_A|Enterprise_E|EnterpriseFlash_F)\d{1,5}$/i, 'InvalidRequestBody'],
  ...['publicIPAddresses', 'loadBalancers'].map(type => [`Microsoft.Network/${type}`, 'sku.tier', ['', 'Regional', 'Global'], 'InvalidRequestFormat']),
  // azure/static-web-apps/plans
  ['Microsoft.Web/staticSites', 'sku.name', staticSiteSkus, 'InvalidSku'],
  ['Microsoft.Web/staticSites', 'sku.tier', ['', ...staticSiteSkus], 'InvalidSku'],
  ['Microsoft.Databricks/workspaces', 'sku.name', ['standard', 'premium', 'trial'], 'InvalidSkuName'],
  ['Microsoft.Synapse/workspaces', 'properties.publicNetworkAccess', access, 'ValidationFailed'],
];

const supportedSkus = (path, value, list) => `The SKU '${value}' is not supported. Supported SKUs: ${list.filter(Boolean).join(', ')}.`;
const messages = {
  InvalidSku: supportedSkus,
  InvalidSkuName: supportedSkus,
  InvalidRequestFormat: () => 'Cannot parse the request.',
  InvalidResourceProperties: (path, value) => (path === 'kind' ? `The account kind '${value}' is not supported by this local Cognitive Services surface.` : null),
  InvalidParameterValue: path => `Invalid value given for parameter ${path.replace('properties.', '').replace(/^./, first => first.toUpperCase())}. Specify a valid parameter value.`,
  InvalidValuesForRequestParameters: path => `Values for request parameters are invalid: ${path.split('.').at(-1)}.`,
};

// Some clients write `caaRecords` where others write `CAARecords`.
const member = (object, name) => object?.[Object.keys(object ?? {}).find(key => key.toLowerCase() === name.toLowerCase())];
const valueAt = (body, path) => path.split('.').reduce(member, body);

/** Whether a write gives a setting another value. An earlier version may have stored one that is refused now, and that must not block an update. */
export const changes = (body, stored, path) => !isDeepStrictEqual(valueAt(body, path), valueAt(stored, path));

function matches(rule, value) {
  if (typeof rule === 'string') return typeof value !== 'object' && String(value).toLowerCase() === rule.toLowerCase();
  if (rule instanceof RegExp) return typeof value === 'string' && rule.test(value);
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return Number.isInteger(number) && number >= rule.min && number <= (rule.max ?? Infinity) && number % (rule.step ?? 1) === 0;
}

/**
 * Refuses a value outside the list or range that Microsoft documents. An absent or null setting is left alone, and so is
 * a stored value, unless a change of another setting gives it another rule.
 */
export function validateDocumentedValues(resourceType, body, stored) {
  for (const [type, pattern, allowed, code] of documentedValues) {
    if (type.toLowerCase() !== resourceType.toLowerCase()) continue;
    const [list, rest] = pattern.split('.*.');
    const items = rest && valueAt(body, list);
    for (const path of rest ? Object.keys(Array.isArray(items) ? items : []).map(index => `${list}.${index}.${rest}`) : [pattern]) {
      const value = valueAt(body, path);
      if (value == null) continue;
      const rulesOf = resource => (typeof allowed === 'function' ? allowed(valueAt(resource, path.slice(0, path.lastIndexOf('.'))), resource) : allowed);
      const rules = rulesOf(body);
      if (!changes(body, stored, path) && isDeepStrictEqual(rules, rulesOf(stored))) continue;
      if (!rules || [rules].flat().some(rule => matches(rule, value))) continue;
      return envelopedError(400, code, messages[code]?.(pattern, value, rules) ?? `The value of the parameter '${pattern}' is invalid.`);
    }
  }
  return null;
}

/** The documented rule of both flexible servers: 8 to 128 characters from three of upper case, lower case, digits and others. */
export const validServerPassword = value => value.length >= 8 && value.length <= 128
  && [/[A-Z]/, /[a-z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(kind => kind.test(value)).length >= 3;
