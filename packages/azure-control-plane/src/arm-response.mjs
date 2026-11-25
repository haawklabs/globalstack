// Keep write-only properties available to local backends without returning
// them in ARM resource bodies or inventory collections.
const writeOnlyProperties = new Map([
  ['microsoft.dbforpostgresql/flexibleservers', 'administratorLoginPassword'],
  ['microsoft.dbformysql/flexibleservers', 'administratorLoginPassword'],
  ['microsoft.sql/servers', 'administratorLoginPassword'],
  ['microsoft.keyvault/vaults/secrets', 'value'],
]);

export function armResponseReplacer(_key, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || typeof value.id !== 'string' || !value.id.startsWith('/subscriptions/')
    || !value.properties || typeof value.properties !== 'object' || Array.isArray(value.properties)) return value;
  const field = writeOnlyProperties.get(String(value.type).toLowerCase());
  if (!field || !Object.hasOwn(value.properties, field)) return value;
  const { [field]: _writeOnly, ...properties } = value.properties;
  return { ...value, properties };
}
