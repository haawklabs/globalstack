import { localVaultUri } from '../../core/src/key-vault-endpoints.mjs';
import { localStorageEndpoints } from '../../core/src/storage-endpoints.mjs';

// Keep write-only properties available to local backends without returning
// them in ARM resource bodies or inventory collections.
export const writeOnlyProperties = new Map([
  ['microsoft.dbforpostgresql/flexibleservers', 'administratorLoginPassword'],
  ['microsoft.dbformysql/flexibleservers', 'administratorLoginPassword'],
  ['microsoft.sql/servers/auditingsettings', 'storageAccountAccessKey'],
  ['microsoft.sql/servers/databases/auditingsettings', 'storageAccountAccessKey'],
  ['microsoft.sql/servers/extendedauditingsettings', 'storageAccountAccessKey'],
  ['microsoft.sql/servers/databases/extendedauditingsettings', 'storageAccountAccessKey'],
  ['microsoft.sql/servers', 'administratorLoginPassword'],
  ['microsoft.keyvault/vaults/secrets', 'value'],
]);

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
  return Array.isArray(body?.value) && !body.id
    ? { ...body, value: body.value.map(resourceBody) }
    : resourceBody(body);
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

export function withoutClusterCredentials(resource) {
  if (String(resource.type).toLowerCase() !== 'microsoft.containerservice/managedclusters' || !resource.properties) return resource;
  const properties = { ...resource.properties };
  const credentials = { serviceprincipalprofile: 'secret', windowsprofile: 'adminpassword', aadprofile: 'serverappsecret' };
  for (const [name, original] of Object.entries(properties)) {
    const field = name.toLowerCase();
    if (!Object.hasOwn(credentials, field) && field !== 'httpproxyconfig') continue;
    if (!original || typeof original !== 'object' || Array.isArray(original)) continue;
    const profile = { ...original };
    properties[name] = profile;
    for (const [key, value] of Object.entries(profile)) {
      if (credentials[field] === key.toLowerCase()) delete profile[key];
      if (field === 'httpproxyconfig' && /^https?proxy$/i.test(key) && typeof value === 'string') {
        profile[key] = value.replace(/^(\s*(?:(?:[a-z][a-z0-9+.-]*:)?\/\/)?)[^/?#]*@/i, '$1');
      }
    }
  }
  return { ...resource, properties };
}

/** Whether a stored gateway certificate list can be shown. An earlier version did not check it. */
export function readableCertificates(list) {
  const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const text = value => value == null || typeof value === 'string';
  return Array.isArray(list) && list.every(item => plain(item) && typeof item.name === 'string' && [item.data, item.password].every(text) && (item.properties === undefined || plain(item.properties)
    && [item.properties.data, item.properties.password, item.properties.keyVaultSecretId].every(text)))
    && new Set(list.map(item => item.name.toLowerCase())).size === list.length;
}

/** A stored resource as reads, references and policies see it. */
export function withoutStoredSecrets(value, type = value.type) {
  if (String(type).toLowerCase() === 'microsoft.app/managedenvironments/storages' && value.properties?.azureFile) {
    const { accountKey, ...azureFile } = value.properties.azureFile;
    return { ...value, properties: { ...value.properties, azureFile } };
  }
  return withoutClusterCredentials(/^microsoft\.sql\/servers\/(databases\/)?(extended)?auditingsettings$/i.test(value.type) ? withoutWriteOnly(value) : value);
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

function withoutWriteOnly(value) {
  if (!value.properties || typeof value.properties !== 'object' || Array.isArray(value.properties)) return value;
  const type = String(value.type).toLowerCase();
  if (type === 'microsoft.network/applicationgateways') return withoutGatewaySecrets(value);
  const field = writeOnlyProperties.get(type);
  if (!field || !Object.hasOwn(value.properties, field)) return value;
  const { [field]: _writeOnly, ...properties } = value.properties;
  return { ...value, properties };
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
export function createArmResponseReplacer({ storage = null, keyVault = null, diagnostics = false, preview = false } = {}) {
  return (key, input) => {
    // Emulator diagnostics stay out of Azure bodies unless a caller asks for them. /_globalstack/capabilities has them per capability.
    if (!diagnostics && process.env.GLOBALSTACK_ARM_DIAGNOSTICS !== 'include' && (key === 'globalstack' || key === 'globalstackDeploymentSteps')) return undefined;
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || typeof input.id !== 'string' || !input.id.startsWith('/subscriptions/')) return input;
    input = withoutClusterCredentials(withoutBillingFeatures(input));
    return withVaultUri(withStorageEndpoints(withoutWriteOnly(leafName(preview && key === 'after' ? input : withoutStoreFields(input))), storage), keyVault);
  };
}

export const armResponseReplacer = createArmResponseReplacer();
