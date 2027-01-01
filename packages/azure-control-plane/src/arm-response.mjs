import { isDeepStrictEqual } from 'node:util';
import { connectionStringFields } from '../../core/src/connection-string-fields.mjs';
import { localVaultUri } from '../../core/src/key-vault-endpoints.mjs';
import { localStorageEndpoints } from '../../core/src/storage-endpoints.mjs';

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const credentialFields = new Set(['sharedaccesskey', 'sharedaccesssignature', 'accountkey', 'instrumentationkey']);
const linkedServiceCredentials = new Set([...credentialFields, 'password', 'pwd']);
const serviceBusAddress = value => value.replace(/^(sb:\/\/[^:/]+)\//i, '$1:5671/');
function maskConnection(value, serviceBusPort = false, credentials = credentialFields) {
  if (typeof value !== 'string') return value;
  let shown = '', copied = 0;
  for (const { name, start, end, value: field } of connectionStringFields(value)) {
    const replacement = credentials.has(name) ? '****' : serviceBusPort && name === 'endpoint'
      ? serviceBusAddress(field) : field;
    if (replacement === field) continue;
    shown += value.slice(copied, start) + replacement;
    copied = end;
  }
  return shown + value.slice(copied);
}
const maskedKeys = value => maskConnection(value);
maskedKeys.holdsMask = value => {
  if (typeof value !== 'string') return false;
  for (const field of connectionStringFields(value)) {
    if (credentialFields.has(field.name) && /^\*+$/.test(field.value)) return true;
  }
  return false;
};
// IoT Hub includes the Service Bus port in the address it returns.
const maskedEndpoint = value => maskConnection(value, true);
maskedEndpoint.holdsMask = maskedKeys.holdsMask;
// API Management answers with the named value that holds a credential. The name given here is a mask: named values are
// not modelled, so no service holds one.
function namedValue(name) {
  const show = value => value == null || show.holdsMask(value) ? value : `{{${name}}}`;
  show.holdsMask = value => typeof value === 'string' && /^\{\{[^{}]*\}\}$/.test(value);
  return show;
}

function maskedSecureStrings(value) {
  if (Array.isArray(value)) {
    const shown = value.map(maskedSecureStrings);
    return shown.some((item, index) => item !== value[index]) ? shown : value;
  }
  if (!plain(value)) return value;
  if (value.type === 'SecureString') return (value.value ?? '') === '' ? value : { type: 'SecureString', value: '**********' };
  const entries = Object.entries(value).map(([key, item]) => [key, maskedSecureStrings(item)]);
  return entries.some(([key, item]) => item !== value[key]) ? Object.fromEntries(entries) : value;
}
maskedSecureStrings.holdsMask = value => value !== null && typeof value === 'object'
  && (value.type === 'SecureString' && value.value === '**********' || Object.values(value).some(maskedSecureStrings.holdsMask));

// A webhook answers with its address without the query, and neither it nor a secret header value.
const webhookBase = url => url.split(/[?#]/, 1)[0].replace(/^(https?:\/\/)[^/]*@/i, '$1');

function publicDestination(destination) {
  const properties = propertyValue(destination, 'properties');
  if (!plain(properties)) return destination;
  const shown = changed(properties, ['deliveryAttributeMappings', 'properties', 'value'], () => undefined, mapping => propertyValue(mapping, 'isSecret') === true);
  const url = propertyValue(shown, 'endpointUrl');
  if (typeof url !== 'string') return shown === properties ? destination : { ...destination, properties: shown };
  const { [propertyName(shown, 'endpointUrl')]: _url, ...rest } = shown;
  return { ...destination, properties: { ...rest, endpointBaseUrl: webhookBase(url) } };
}

// The base address alone is the mask of the full one, and only a read adds it next to the full one.
publicDestination.holdsMask = destination => String(propertyValue(destination, 'endpointType')).toLowerCase() === 'webhook'
  && propertyValue(propertyValue(destination, 'properties'), 'endpointUrl') == null;
publicDestination.written = destination => {
  const properties = propertyValue(destination, 'properties');
  if (!propertyValue(properties, 'endpointUrl') || propertyName(properties, 'endpointBaseUrl') === undefined) return destination;
  const { [propertyName(properties, 'endpointBaseUrl')]: _base, ...rest } = properties;
  return { ...destination, [propertyName(destination, 'properties')]: rest };
};
publicDestination.masked = 'properties.endpointUrl';

const secureType = type => typeof type === 'string' && /^secure(string|object)$/i.test(type) ? type.toLowerCase() : null;
const byName = object => new Map(Object.entries(plain(object) ? object : {}).map(([name, value]) => [name.toLowerCase(), value]));
const declarationsOf = properties => byName(propertyValue(propertyValue(properties, 'definition'), 'parameters'));
const declaredType = (declared, name) => propertyValue(declared.get(name.toLowerCase()), 'type');
const secureParameterType = (declared, name, item) => secureType(declaredType(declared, name)) || secureType(propertyValue(item, 'type'));
function publicParameters(parameters, properties) {
  if (!plain(parameters)) return parameters;
  const declared = declarationsOf(properties);
  return changed(parameters, ['*', 'value'], omitted, (item, name) =>
    Boolean(secureParameterType(declared, name, item)));
}

function workflowDefinition(properties) {
  const definition = propertyValue(properties, 'definition');
  return Object.fromEntries(Object.entries(plain(definition) ? definition : {})
    .filter(([name, value]) => !['contentversion', '$schema'].includes(name.toLowerCase())
      && !(name.toLowerCase() === 'parameters' && plain(value) && Object.keys(value).length === 0)));
}

/** Every value under the names, each a dotted path. Names that differ only in case are all read. */
const pick = (value, names) => names.map(name => name.split('.').reduce((found, part) => found.flatMap(node => !plain(node) ? []
  : Object.keys(node).filter(key => key.toLowerCase() === part.toLowerCase()).map(key => node[key])), [value]));

// `belongs` gives what a secret belongs to, from the properties and from the object that holds it. A stored secret is
// only kept while that stays the same. Without `show`, a read leaves the value out.
const secret = (path, belongs = () => null, show, locations) => ({ path, belongs, show, locations });
const beside = (...names) => properties => pick(properties, names);
const holderBeside = (...names) => (_, holder) => pick(holder, names);

const destinationOf = name => {
  const destination = beside(`${name}.endpointType`, `${name}.properties.endpointUrl`,
    `${name}.properties.endpointBaseUrl`, `${name}.properties.resourceId`);
  return (properties, _holder, previous = properties) => {
    const [type, addresses, bases, resource] = destination(properties);
    const urls = addresses.filter(url => url != null);
    if (urls.length) return [type, urls, resource];
    const storedUrls = properties === previous ? [] : destination(previous)[1];
    const [storedUrl] = storedUrls;
    if (storedUrls.length === 1 && typeof storedUrl === 'string' && isDeepStrictEqual(bases, [webhookBase(storedUrl)])) {
      return [type, storedUrls, resource];
    }
    return [type, urls, resource, bases];
  };
};
function* webhookSecrets(destination) {
  yield* fieldsAt(destination, ['properties', 'endpointUrl']);
  for (const [path, value] of fieldsAt(destination, ['properties', 'deliveryAttributeMappings', 'properties', 'value'],
    { only: holder => propertyValue(holder, 'isSecret') === true })) {
    yield [path.map(step => typeof step === 'object' ? { ...step, header: true } : step), value];
  }
}
const eventSubscription = ['destination', 'deliveryWithResourceIdentity.destination']
  .map(path => secret(path, destinationOf(path), publicDestination, webhookSecrets));

function* secureStrings(value, path = []) {
  if (value?.type === 'SecureString') {
    if (Object.hasOwn(value, 'value')) yield [[...path, 'value'], value.value, '**********'];
    return;
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      path.push({ name: item?.name, index });
      yield* secureStrings(item, path);
      path.pop();
    }
  } else if (plain(value)) {
    for (const [key, item] of Object.entries(value)) {
      path.push(key);
      yield* secureStrings(item, path);
      path.pop();
    }
  }
}

const linkedServiceOwners = {
  HttpServer: ['url', 'authenticationType', 'userName'],
  AzureKeyVault: ['baseUrl'],
  AzureBlobStorage: ['serviceEndpoint', 'url', 'accountName', 'sasUri', 'servicePrincipalId', 'tenant', 'credential'],
  AzureSqlDatabase: ['server', 'database', 'userName', 'authenticationType', 'servicePrincipalId', 'tenant', 'credential'],
  AzurePostgreSql: ['server', 'port', 'database', 'username', 'authenticationType', 'credential'],
};
linkedServiceOwners.AzureBlobFS = linkedServiceOwners.AzureBlobStorage;
function linkedServiceOwner(properties, _holder = null, previous = properties) {
  const { type, typeProperties, connectVia } = properties;
  const ownerFields = Object.hasOwn(linkedServiceOwners, type) ? linkedServiceOwners[type] : [];
  const target = pick(typeProperties, ownerFields);
  let connection = typeProperties?.connectionString;
  if (typeProperties && !Object.hasOwn(typeProperties, 'connectionString')) connection = previous.typeProperties?.connectionString;
  if (connection?.type === 'SecureString') {
    connection = connection.value === '**********' || connection.value == null
      ? previous.typeProperties?.connectionString?.value : connection.value;
  }
  return [type, target, maskConnection(connection, false, linkedServiceCredentials), pick(connectVia, ['type', 'referenceName'])];
}

const storageConnectionString = /storage-connection-string/i;
function* redisCredentials(config) {
  for (const [name, value] of Object.entries(plain(config) ? config : {})) {
    if (storageConnectionString.test(name)) yield [[name], value];
  }
}
const publicRedisConfig = config => config && Object.fromEntries(Object.entries(plain(config) ? config : {})
  .filter(([name]) => !storageConnectionString.test(name)));

const auditing = ['servers', 'servers/databases'].flatMap(parent => ['auditingsettings', 'extendedauditingsettings'].map(name => [`microsoft.sql/${parent}/${name}`,
  [secret('storageAccountAccessKey', beside('storageEndpoint', 'storageAccountSubscriptionId'))]]));
const logger = beside('loggerType', 'resourceId', 'credentials.name', 'credentials.endpointAddress', 'credentials.identityClientId');
const route = ['endpointUri', 'entityPath', 'containerName', 'databaseName', 'collectionName', 'authenticationType', 'identity'];
const routeKeyOwner = (_, holder) => {
  const [connections, ...target] = pick(holder, ['connectionString', ...route]);
  return [target, connections.map(maskedEndpoint)];
};
const routes = ['serviceBusQueues', 'serviceBusTopics', 'eventHubs', 'storageContainers', 'cosmosDBSqlContainers', 'cosmosDBSqlCollections']
  .flatMap(kind => [secret(`routing.endpoints.${kind}.connectionString`, holderBeside(...route), maskedEndpoint),
    ...['primaryKey', 'secondaryKey'].map(key => secret(`routing.endpoints.${kind}.${key}`, routeKeyOwner))]);
const keys = [secret('primaryKey'), secret('secondaryKey')];
const mountDestination = holder => pick(holder, ['type', 'accountName', 'shareName']);
const mounts = [secret('siteConfig.azureStorageAccounts.*.accessKey', (_, holder) => mountDestination(holder))];

// Keep write-only properties available to local backends without returning them in ARM resource bodies or inventory
// collections. A path is below `properties`, also reaches into lists, and `*` stands for every name of a map.
export const writeOnlyProperties = new Map([
  ['microsoft.dbforpostgresql/flexibleservers', [secret('administratorLoginPassword')]],
  ['microsoft.dbformysql/flexibleservers', [secret('administratorLoginPassword')]],
  ...auditing,
  ['microsoft.sql/servers', [secret('administratorLoginPassword')]],
  ['microsoft.synapse/workspaces', [secret('sqlAdministratorLoginPassword')]],
  ['microsoft.keyvault/vaults/secrets', [secret('value')]],
  ['microsoft.app/managedenvironments', [
    secret('appLogsConfiguration.logAnalyticsConfiguration.sharedKey', beside('appLogsConfiguration.logAnalyticsConfiguration.customerId')),
    secret('appInsightsConfiguration.connectionString'), secret('daprAIInstrumentationKey'), secret('daprAIConnectionString'),
    secret('customDomainConfiguration.certificateValue', beside('customDomainConfiguration.dnsSuffix')),
    secret('customDomainConfiguration.certificatePassword', beside('customDomainConfiguration.dnsSuffix', 'customDomainConfiguration.certificateValue')),
    secret('openTelemetryConfiguration.destinationsConfiguration.dataDogConfiguration.key', beside('openTelemetryConfiguration.destinationsConfiguration.dataDogConfiguration.site'))]],
  // Only the answer that creates a cache has its keys.
  ['microsoft.cache/redis', [secret('accessKeys'), secret('redisConfiguration',
    holderBeside('storage-subscription-id'), publicRedisConfig, redisCredentials)]],
  ['microsoft.apimanagement/service/subscriptions', keys],
  ['microsoft.apimanagement/service/loggers', [secret('credentials.instrumentationKey', logger, namedValue('Logger-Credentials')),
    secret('credentials.connectionString', logger, maskedKeys)]],
  ['microsoft.apimanagement/service/caches', [secret('connectionString', beside('resourceId', 'useFromLocation'), namedValue('Cache-Credentials'))]],
  ['microsoft.devices/iothubs', [secret('storageEndpoints.$default.connectionString', beside(...['containerName', 'authenticationType', 'identity']
    .map(name => `storageEndpoints.$default.${name}`)), maskedKeys), ...routes]],
  ...['servicebus/namespaces', 'servicebus/namespaces/queues', 'servicebus/namespaces/topics', 'eventhub/namespaces', 'eventhub/namespaces/eventhubs']
    .map(parent => [`microsoft.${parent}/authorizationrules`, keys]),
  ['microsoft.eventgrid/eventsubscriptions', eventSubscription],
  ['microsoft.eventgrid/systemtopics/eventsubscriptions', eventSubscription],
  ['microsoft.logic/workflows', [secret('parameters', undefined, publicParameters)]],
  ['microsoft.datafactory/factories/linkedservices', [secret('*', linkedServiceOwner, maskedSecureStrings, secureStrings)]],
  ['microsoft.web/sites', mounts],
  ['microsoft.web/sites/slots', mounts],
]);

// Azure property names have no case.
function propertyName(value, name) {
  if (!plain(value)) return undefined;
  if (Object.hasOwn(value, name)) return name;
  const wanted = name.toLowerCase();
  return Object.keys(value).find(key => key.toLowerCase() === wanted);
}
function propertyValue(value, name) {
  const key = propertyName(value, name);
  return key === undefined ? undefined : value[key];
}

/** The value with what stands at `path` replaced, or without it for undefined. The same object when nothing changes. */
function changed(value, path, show, only, name) {
  if (Array.isArray(value)) {
    const list = value.map(item => changed(item, path, show, only));
    return list.some((item, index) => item !== value[index]) ? list : value;
  }
  if (path[0] === '*') {
    if (!plain(value)) return value;
    const entries = Object.entries(value).map(([name, item]) => [
      name, path.length === 1 ? show(item, value) : changed(item, path.slice(1), show, only, name),
    ]);
    return entries.some(([name, item]) => item !== value[name]) ? Object.fromEntries(entries) : value;
  }
  if (!plain(value) || path.length === 1 && only && !only(value, name)) return value;
  const wanted = path[0].toLowerCase();
  let result = value;
  for (const key of Object.keys(value)) {
    if (key.toLowerCase() !== wanted) continue;
    const next = path.length > 1 ? changed(value[key], path.slice(1), show, only, name) : show(value[key], value);
    if (next === value[key]) continue;
    if (result === value) result = { ...value };
    if (next === undefined) delete result[key];
    else result[key] = next;
  }
  return result;
}

// Azure returns a child resource's own segment in name (the full path stays in id); the store keys children by full path.
// App Service deployment slots are the exception and keep the site/slot name.
function leafName(value) {
  if (typeof value.name !== 'string' || !value.name.includes('/') || typeof value.type !== 'string' || value.type.split('/').length < 3) return value;
  if (value.type.toLowerCase() === 'microsoft.web/sites/slots') return value;
  const leaf = value.name.split('/').at(-1);
  return value.id.toLowerCase().endsWith(`/${leaf.toLowerCase()}`) ? { ...value, name: leaf } : value;
}

// The store keeps the API version and group name of each resource next to its body. Azure returns neither.
function withoutStoreFields(value) {
  if (!Object.hasOwn(value, 'apiVersion') && !Object.hasOwn(value, 'resourceGroupName')) return value;
  const { apiVersion: _apiVersion, resourceGroupName: _group, ...rest } = value;
  return rest;
}

export function resourceResponse(body) {
  return eachResource(body, resourceBody);
}

/** An answer without the values that Azure hides: in the resource or the list entries, not in values that look like a resource. */
export function hiddenResponse(body, read) {
  return eachResource(body, resource => withoutHiddenValues(resource, read));
}

function eachResource(body, change) {
  return Array.isArray(body?.value) && !body.id ? { ...body, value: body.value.map(change) } : change(body);
}

function resourceBody(value) {
  if (typeof value?.id !== 'string' || !value.id.startsWith('/subscriptions/')) return value;
  const type = String(value.type).toLowerCase();
  if (type === 'microsoft.dbformysql/flexibleservers') {
    const { identity, ...resource } = value;
    return !identity?.type || identity.type === 'None' ? resource : value;
  }
  const { properties } = value;
  if (!properties) return value;
  if (type === 'microsoft.app/containerapps' && value.globalstack?.syntheticIngress) {
    return { ...value, properties: { ...properties, configuration: { ...properties.configuration, ingress: null } } };
  }
  if (type === 'microsoft.apimanagement/service/apis') {
    return { ...value, properties: { ...properties, apiRevision: properties.apiRevision ?? '1', isCurrent: properties.isCurrent ?? true } };
  }
  if (type === 'microsoft.compute/virtualmachines' || type === 'microsoft.compute/virtualmachinescalesets') {
    const clean = profile => {
      if (!profile.additionalCapabilities || Object.keys(profile.additionalCapabilities).length) return profile;
      const { additionalCapabilities: _empty, ...rest } = profile;
      return rest;
    };
    const profile = properties.virtualMachineProfile;
    return { ...value, properties: type === 'microsoft.compute/virtualmachinescalesets' && profile
      ? { ...clean(properties), virtualMachineProfile: clean(profile) } : clean(properties) };
  }
  if (type === 'microsoft.cache/redisenterprise' || type === 'microsoft.cache/redisenterprise/databases') {
    const state = properties.provisioningState;
    return { ...value, properties: { ...properties, resourceState: state === 'Succeeded' ? 'Running' : state } };
  }
  if (type === 'microsoft.logic/workflows' && properties.definition) {
    const { definition, parameters } = properties;
    return { ...value, properties: { ...properties, parameters: parameters ?? {},
      definition: { ...definition, parameters: definition.parameters ?? {} } } };
  }
  return value;
}

const siteSettingFields = ['appSettings', 'connectionStrings'];
const clusterCredentials = { serviceprincipalprofile: 'secret', windowsprofile: 'adminpassword', aadprofile: 'serverappsecret' };
const apiCertificateLists = ['certificates', 'hostnameConfigurations'];

export function withoutClusterCredentials(resource) {
  if (String(resource.type).toLowerCase() !== 'microsoft.containerservice/managedclusters' || !resource.properties) return resource;
  const properties = { ...resource.properties };
  for (const [name, original] of Object.entries(properties)) {
    const field = name.toLowerCase();
    if (!Object.hasOwn(clusterCredentials, field) && field !== 'httpproxyconfig') continue;
    if (!original || typeof original !== 'object' || Array.isArray(original)) continue;
    const profile = { ...original };
    properties[name] = profile;
    for (const [key, value] of Object.entries(profile)) {
      if (clusterCredentials[field] === key.toLowerCase()) delete profile[key];
      if (field === 'httpproxyconfig' && /^https?proxy$/i.test(key) && typeof value === 'string') {
        profile[key] = value.replace(/^(\s*(?:(?:[a-z][a-z0-9+.-]*:)?\/\/)?)[^/?#]*@/i, '$1');
      }
    }
  }
  return { ...resource, properties };
}

/** Whether a stored gateway certificate list can be shown. An earlier version did not check it. */
export function readableCertificates(list) {
  const text = value => value == null || typeof value === 'string';
  return Array.isArray(list) && list.every(item => plain(item) && typeof item.name === 'string' && [item.data, item.password].every(text) && (item.properties === undefined || plain(item.properties)
    && [item.properties.data, item.properties.password, item.properties.keyVaultSecretId].every(text)))
    && new Set(list.map(item => item.name.toLowerCase())).size === list.length;
}

const auditingType = /^microsoft\.sql\/servers\/(databases\/)?(extended)?auditingsettings$/i;

/**
 * A stored resource without storage account keys (environment storages, SQL auditing) and cluster credentials. The other
 * write-only values stay: this is not yet what a read returns.
 */
export function withoutStorageAndClusterSecrets(value, type = value.type) {
  if (String(type).toLowerCase() === 'microsoft.app/managedenvironments/storages' && value.properties?.azureFile) {
    const { accountKey, ...azureFile } = value.properties.azureFile;
    return { ...value, properties: { ...value.properties, azureFile } };
  }
  return withoutClusterCredentials(auditingType.test(value.type) ? withoutWriteOnly(value) : value);
}

function withoutHiddenValues(value, read) {
  const properties = value?.properties;
  if (typeof value?.id !== 'string' || !properties || typeof properties !== 'object' || Array.isArray(properties)) return value;
  const type = String(value.type).toLowerCase();
  if (type === 'microsoft.web/sites' || type === 'microsoft.web/sites/slots') {
    if (properties.siteConfig == null) return value;
    const siteConfig = { ...(typeof properties.siteConfig === 'object' ? properties.siteConfig : {}) };
    for (const field of siteSettingFields) siteConfig[field] = null;
    // The mounts carry storage account keys, which only their list action returns.
    if (siteConfig.azureStorageAccounts != null) siteConfig.azureStorageAccounts = null;
    return { ...value, properties: { ...properties, siteConfig } };
  }
  if (type === 'microsoft.web/sites/config' || type === 'microsoft.web/sites/slots/config') {
    const name = value.id.split('/').at(-1).toLowerCase();
    if (name === 'web') {
      const config = { ...properties, ...(properties.azureStorageAccounts != null && { azureStorageAccounts: null }) };
      for (const field of siteSettingFields) config[field] = null;
      return { ...value, properties: config };
    }
    if (read && ['authsettings', 'azurestorageaccounts', 'backup', 'metadata', 'appsettings', 'connectionstrings'].includes(name)) {
      return { ...value, properties: {} };
    }
  }
  if (type === 'microsoft.apimanagement/service') {
    const clean = { ...properties };
    for (const field of apiCertificateLists) {
      // An older version may have stored something else than a list.
      if (clean[field] != null && !Array.isArray(clean[field])) delete clean[field];
      else if (clean[field]) clean[field] = clean[field].map(item => {
        const { certificatePassword, encodedCertificate, ...rest } = item !== null && typeof item === 'object' ? item : {};
        return rest;
      });
    }
    return { ...value, properties: clean };
  }
  return value;
}

/** An application gateway without its certificate data and passwords. Any other resource stays as it is. */
export function withoutGatewaySecrets(value) {
  if (String(value.type).toLowerCase() !== 'microsoft.network/applicationgateways' || value.properties?.sslCertificates === undefined) return value;
  const stored = value.properties.sslCertificates;
  const sslCertificates = !readableCertificates(stored) ? [] : stored.map(item => {
    const { data, password, ...entry } = item;
    if (!entry.properties) return entry;
    const { data: _data, password: _password, ...properties } = entry.properties;
    return { ...entry, properties };
  });
  return { ...value, properties: { ...value.properties, sslCertificates } };
}

const omitted = () => undefined;
const shownAs = (properties, { path, show = omitted }) => changed(properties, path.split('.'), show);

function withoutWriteOnly(value) {
  if (!plain(value.properties)) return value;
  const type = String(value.type).toLowerCase();
  if (type === 'microsoft.network/applicationgateways') return withoutGatewaySecrets(value);
  let { properties } = value;
  for (const entry of writeOnlyProperties.get(type) ?? []) properties = shownAs(properties, entry);
  return properties === value.properties ? value : { ...value, properties };
}

/** A stored resource as reference() and the portal show it: without everything that a read leaves out. */
export function readableResource(value) {
  const stored = withoutStorageAndClusterSecrets(value);
  // The auditing settings are done already.
  return withoutHiddenValues(auditingType.test(value.type) ? stored : withoutWriteOnly(stored), true);
}

const siteLogSecrets = ['applicationLogs.azureBlobStorage.sasUrl', 'applicationLogs.azureTableStorage.sasUrl',
  'httpLogs.azureBlobStorage.sasUrl'].flatMap(path => [path, 'siteConfig.' + path]).map(path => path.split('.'));
const siteOrSlot = /^Microsoft\.Web\/sites(?:\/slots)?$/i;

export function withoutPreviewSiteLogSecrets(resource) {
  if (!resource || !/^Microsoft\.Web\/sites(?:\/slots)?(?:\/config)?$/i.test(resource.type)) return resource;
  let { properties } = resource;
  for (const path of siteLogSecrets) properties = changed(properties, path, omitted);
  return properties === resource.properties ? resource : { ...resource, properties };
}

export function changedPreviewSiteLogSecrets(before, after) {
  if (!siteOrSlot.test(after.type)) return false;
  const credentials = resource => {
    const values = new Map();
    for (const parts of siteLogSecrets) {
      for (const [path, value] of fieldsAt(resource.properties, parts, { allMatches: true })) {
        const key = path.map(part => typeof part === 'string' ? part.toLowerCase() : part.index).join('.');
        if (!values.has(key)) values.set(key, []);
        values.get(key).push(value);
      }
    }
    return values;
  };
  return !isDeepStrictEqual(credentials(before), credentials(after));
}

export function readablePreviewResource(resource) {
  const visible = withoutPreviewSiteLogSecrets(readableResource(resource));
  if (resource.type !== 'Microsoft.Insights/components') return visible;
  const hide = object => Object.fromEntries(Object.entries(object)
    .filter(([key]) => !/^(instrumentationKey|connectionString)$/i.test(key)));
  return { ...hide(visible), properties: visible.properties == null ? visible.properties : hide(visible.properties) };
}

function* fieldsAt(value, parts, options, path = [], offset = 0, name) {
  if (offset === parts.length) {
    yield [[...path], value];
  } else if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      path.push({ name: item?.name, index });
      yield* fieldsAt(item, parts, options, path, offset, name);
      path.pop();
    }
  } else if (plain(value)) {
    const part = parts[offset];
    const wanted = part.toLowerCase(), { allMatches, only } = options ?? {};
    const keys = part === '*' ? Object.keys(value) : allMatches
      ? Object.keys(value).filter(key => key.toLowerCase() === wanted) : [propertyName(value, part)];
    for (const key of keys) {
      if (key === undefined || part !== '*' && offset + 1 === parts.length && only && !only(value, name)) continue;
      path.push(key);
      yield* fieldsAt(value[key], parts, options, path, offset + 1, part === '*' ? key : name);
      path.pop();
    }
  }
}

function* storedSecrets(properties, { path, show, locations }) {
  for (const [prefix, value] of fieldsAt(properties, path.split('.'))) {
    if (locations) {
      for (const [suffix, held, mask] of locations(value)) yield [[...prefix, ...suffix], held, mask];
    } else {
      const mask = show?.(value);
      if (mask !== value) yield [prefix, value, mask];
    }
  }
}

const ambiguousHeader = Symbol();

// An entry without a name is known by its place.
function stepper() {
  const indexes = new WeakMap(), headerIndexes = new WeakMap();
  const at = (node, step) => {
    const list = Array.isArray(node);
    if (list && typeof step?.name !== 'string') return node[step?.index] && typeof node[step.index].name !== 'string' ? step.index : undefined;
    if (!list && (!plain(node) || typeof step !== 'string')) return undefined;
    if (!list && Object.hasOwn(node, step)) return step;
    const header = list && step.header;
    const cache = header ? headerIndexes : indexes;
    let index = cache.get(node);
    if (!index) {
      cache.set(node, index = new Map());
      for (const [key, item] of Object.entries(node)) {
        const name = list ? item?.name : key.toLowerCase();
        if (typeof name !== 'string') continue;
        const lookup = header ? name.toLowerCase() : name;
        index.set(lookup, index.has(lookup) ? (header ? ambiguousHeader : undefined) : key);
      }
    }
    const name = list ? step.name : step;
    return index.get(list && !header ? name : name.toLowerCase());
  };
  // The object that holds the last step.
  at.holder = (root, path) => {
    let node = root;
    for (const step of path.slice(0, -1)) {
      const key = at(node, step);
      if (key === undefined || key === ambiguousHeader) return key;
      node = node[key];
    }
    return plain(node) ? node : undefined;
  };
  return at;
}

const stringCredential = value => typeof value === 'string';
const keepCredential = Symbol(), refuseCredential = Symbol();
function credentialUpdate(value, held, same, valid = stringCredential, mask) {
  if (value != null && (mask === undefined || !isDeepStrictEqual(value, mask))) {
    return valid(value) ? undefined : refuseCredential;
  }
  if (held == null || held === '') return;
  return same() ? keepCredential : refuseCredential;
}

const parameterTypes = new Map([
  ['string', stringCredential], ['securestring', stringCredential],
  ['object', plain], ['secureobject', value => plain(value) || Array.isArray(value)],
  ['array', Array.isArray], ['bool', value => typeof value === 'boolean'],
  ['int', Number.isInteger], ['float', value => typeof value === 'number'],
]);
const parameterReference = value => plain(value) && plain(value.keyVault)
  && typeof value.keyVault.id === 'string' && value.keyVault.id.length > 0
  && typeof value.secretName === 'string' && value.secretName.length > 0;

export function refusedMountPolicy(sent, prepared, final) {
  const at = stepper();
  for (const [name, mount] of Object.entries(prepared ?? {})) {
    const key = at(mount, 'accessKey');
    const supplied = sent?.[at(sent, name)];
    if (key === undefined || credentialUpdate(propertyValue(supplied, 'accessKey'), mount[key], () => true) !== keepCredential) continue;
    const nextName = at(final, name);
    const next = nextName === undefined ? undefined : final[nextName];
    if (!isDeepStrictEqual(next?.[at(next, 'accessKey')], mount[key])
      || !isDeepStrictEqual(mountDestination(next), mountDestination(mount))) {
      return `properties.siteConfig.azureStorageAccounts.${name}.accessKey`;
    }
  }
}

export const withoutMountKeys = mounts => changed(mounts, ['*', 'accessKey'], omitted);

/**
 * A write keeps a stored secret that it leaves out, or sends back as the mask that was read, only while what the secret
 * belongs to is unchanged and a read of the result still hides it.
 * Returns { body }, or { refused } with the property of a value that cannot be kept.
 */
export function withStoredWriteOnly(type, body, stored) {
  type = type.toLowerCase();
  const entries = writeOnlyProperties.get(type), sent = body?.properties;
  if (!entries || !plain(sent)) return { body };
  const at = stepper(), owned = new WeakSet();
  const own = node => {
    if (owned.has(node)) return node;
    const copy = Array.isArray(node) ? [...node] : { ...node };
    owned.add(copy);
    return copy;
  };
  let result = sent;
  const before = stored?.properties;
  const view = { ...before, ...sent };
  const carried = [];
  // Copies what is on the way, once, so that neither the request nor the store changes.
  const write = (path, value) => {
    let node = result = own(result);
    const top = at(result, path[0]) ?? path[0];
    for (const step of path.slice(0, -1)) {
      const key = at(node, step);
      node = node[key] = own(node[key]);
    }
    const key = at(node, path.at(-1)) ?? path.at(-1);
    Object.defineProperty(node, key, { value, enumerable: true, configurable: true, writable: true });
    view[top] = result[top];
  };
  const refusal = path => ({ refused: `properties.${path.filter(step => typeof step === 'string').join('.')}` });

  if (type === 'microsoft.logic/workflows') {
    const previous = declarationsOf(before), declared = declarationsOf(view);
    const pending = propertyValue(sent, 'parameters'), submitted = byName(pending);
    const storedParameters = propertyValue(before, 'parameters');
    const top = propertyName(view, 'parameters');
    const altered = !isDeepStrictEqual(workflowDefinition(view), workflowDefinition(before));
    for (const [name, item] of Object.entries(plain(storedParameters) ? storedParameters : {})) {
      const type = secureParameterType(previous, name, item);
      const field = propertyName(item, propertyValue(item, 'value') == null ? 'reference' : 'value');
      if (!type || !field) continue;
      const path = [top, name, field];
      const key = name.toLowerCase(), replacement = submitted.get(key);
      if (plain(pending) && !submitted.has(key)) continue;
      const nextItem = pending === undefined ? item : replacement;
      const nextType = declaredType(declared, name) ?? propertyValue(nextItem, 'type') ?? type;
      const value = propertyValue(replacement, 'value'), reference = propertyValue(replacement, 'reference');
      const valid = parameterTypes.get(String(nextType).toLowerCase()) ?? (() => false);
      if (credentialUpdate(value, undefined, null, valid) === refuseCredential) return refusal([top, name, 'value']);
      if (credentialUpdate(reference, undefined, null, parameterReference) === refuseCredential) return refusal([top, name, 'reference']);
      if (value != null || reference != null) continue;
      const decision = credentialUpdate(undefined, item[field], () => plain(nextItem)
        && !altered && secureParameterType(declared, name, nextItem) === type);
      if (decision === refuseCredential) return refusal(path);
      if (decision !== keepCredential) continue;
      if (field.toLowerCase() === 'value') carried.push([path, item[field]]);
      if (pending !== undefined) write(path, item[field]);
    }
  } else if (plain(before)) {
    for (const entry of entries) {
      const unchanged = new Map();
      for (const [path, held, mask] of storedSecrets(before, entry)) {
        const [top] = path, given = at(sent, top) !== undefined;
        const next = given ? result : view;
        const holder = at.holder(next, path);
        if (holder === ambiguousHeader) return refusal(path);
        const header = path.at(-3)?.header;
        if (header && !holder && at.holder(next, path.slice(0, -1))) return refusal(path);
        const key = holder && at(holder, path.at(-1));
        const value = key === undefined ? undefined : holder[key];
        const there = at.holder(before, path);
        const linkedService = entry.locations === secureStrings;
        if (!there || !holder && !linkedService) continue;
        const about = !linkedService && entry.belongs.length > 1 ? holder : null;
        const same = () => {
          if (!unchanged.has(about)) unchanged.set(about, there !== ambiguousHeader
            && isDeepStrictEqual(entry.belongs(view, holder, before), entry.belongs(before, there)));
          return unchanged.get(about);
        };
        if (!holder && given) {
          const wrapper = path.slice(0, -1), parent = at.holder(result, wrapper);
          if (parent && typeof wrapper.at(-1) === 'string' && at(parent, wrapper.at(-1)) === undefined) {
            const decision = credentialUpdate(undefined, held, same);
            if (decision === refuseCredential) return refusal(path);
            if (decision === keepCredential) {
              write(wrapper, there);
              carried.push([path, held]);
            }
          }
        }
        if (!holder || linkedService && holder.type !== 'SecureString') continue;
        const decision = credentialUpdate(given ? value : undefined, held, same, stringCredential, mask);
        if (decision === refuseCredential) return refusal(path);
        if (decision !== keepCredential) continue;
        carried.push([path, held]);
        if (given || path.length === 1) write(path, held);
      }
    }
  }
  if (carried.length) {
    // What a read hides can depend on other fields of the resource, which this write may have changed.
    const shown = entries.reduce(shownAs, view);
    for (const [path, held] of carried) {
      const holder = at.holder(shown, path);
      if (holder === ambiguousHeader) return refusal(path);
      const key = holder && at(holder, path.at(-1));
      if (key !== undefined && isDeepStrictEqual(holder[key], held)) return refusal(path);
    }
  }
  for (const { path, show } of entries) {
    let masked = false;
    if (show?.holdsMask) changed(result, path.split('.'), value => { masked ||= show.holdsMask(value); return value; });
    if (masked) return { refused: ['properties', path, show.masked].filter(Boolean).join('.') };
    if (show?.written) result = changed(result, path.split('.'), show.written);
  }
  return { body: result === sent ? body : { ...body, properties: result } };
}

function withStorageEndpoints(value, storage) {
  if (!storage?.suffix || String(value.type).toLowerCase() !== 'microsoft.storage/storageaccounts' || !value.properties) return value;
  const properties = { ...value.properties };
  for (const key of ['primaryEndpoints', 'secondaryEndpoints']) {
    if (properties[key]) properties[key] = localStorageEndpoints(properties[key], storage.origin, storage.suffix);
  }
  return { ...value, properties };
}

export function withoutBillingFeatures(input) {
  if (!input.globalstack?.billingFeatures || String(input.type).toLowerCase() !== 'microsoft.insights/components') return input;
  const { billingFeatures: _billing, ...globalstack } = input.globalstack;
  return { ...input, globalstack };
}

function withVaultUri(value, keyVault) {
  if (!keyVault?.suffix || String(value.type).toLowerCase() !== 'microsoft.keyvault/vaults' || !value.properties?.vaultUri) return value;
  return { ...value, properties: { ...value.properties, vaultUri: localVaultUri(value.properties.vaultUri, keyVault.origin, keyVault.suffix) } };
}

/**
 * JSON replacer for ARM bodies. `storage` and `keyVault` are { origin, suffix } when those endpoints are served
 * under a local suffix.
 */
export function createArmResponseReplacer({ storage = null, keyVault = null, diagnostics = false } = {}) {
  return (key, input) => {
    // Emulator diagnostics stay out of Azure bodies unless a caller asks for them. /_globalstack/capabilities has them per capability.
    if ((key === 'globalstack' || key === 'globalstackDeploymentSteps') && !diagnostics && process.env.GLOBALSTACK_ARM_DIAGNOSTICS !== 'include') return undefined;
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || typeof input.id !== 'string' || !input.id.startsWith('/subscriptions/')) return input;
    input = withoutClusterCredentials(withoutBillingFeatures(input));
    return withVaultUri(withStorageEndpoints(withoutWriteOnly(leafName(withoutStoreFields(input))), storage), keyVault);
  };
}

export const armResponseReplacer = createArmResponseReplacer();

const generatedProperties = new Map([
  ['Microsoft.Insights/privateLinkScopes', ['scopeId']],
  ['Microsoft.ManagedIdentity/userAssignedIdentities', ['principalId', 'clientId']],
  ['Microsoft.Sql/servers/databases', ['databaseId']],
  ['Microsoft.Compute/disks', ['uniqueId', 'timeCreated']],
]);

export function withoutGeneratedValues(resource, existing) {
  const omit = (fields, names, stable) => Object.fromEntries(Object.entries(fields)
    .filter(([name, value]) => !names.includes(name) || stable?.[name] === value));
  return { ...resource,
    ...(resource.properties && { properties: omit(resource.properties,
      ['resourceGuid', ...(generatedProperties.get(resource.type) ?? [])], existing?.properties) }),
    ...(resource.identity && { identity: omit(resource.identity, ['principalId'], existing?.identity) }),
  };
}
