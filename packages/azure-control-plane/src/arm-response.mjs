import { localStorageEndpoints } from '../../core/src/storage-endpoints.mjs';

// Keep write-only properties available to local backends without returning
// them in ARM resource bodies or inventory collections.
const writeOnlyProperties = new Map([
  ['microsoft.dbforpostgresql/flexibleservers', 'administratorLoginPassword'],
  ['microsoft.dbformysql/flexibleservers', 'administratorLoginPassword'],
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

function withoutWriteOnly(value) {
  if (!value.properties || typeof value.properties !== 'object' || Array.isArray(value.properties)) return value;
  const field = writeOnlyProperties.get(String(value.type).toLowerCase());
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

/** JSON replacer for ARM bodies. `storage` is { origin, suffix } when storage endpoints are served under a local suffix. */
export function createArmResponseReplacer({ storage = null } = {}) {
  return (_key, input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || typeof input.id !== 'string' || !input.id.startsWith('/subscriptions/')) return input;
    return withStorageEndpoints(withoutWriteOnly(leafName(input)), storage);
  };
}

export const armResponseReplacer = createArmResponseReplacer();
