import { changes } from './documented-values.mjs';
import { envelopedError } from './provider-validation-support.mjs';

// The published sizes of both flexible servers are VM names: family, vCores, features, and a version. The family sets the tier.
// New sizes of these families appear without notice, so the pattern accepts them. Every published size has premium storage ('s').
// learn.microsoft.com/azure/postgresql/compute-storage/concepts-compute and /azure/mysql/flexible-server/concepts-service-tiers-storage
const features = '[abdeilmnoprt]{0,3}s';
const serverSizes = {
  burstable: new RegExp(`^Standard_B[1-9]\\d{0,2}${features}(_v[1-9]\\d?)?$`, 'i'),
  generalpurpose: new RegExp(`^Standard_DC?[1-9]\\d{0,2}${features}_v[1-9]\\d?$`, 'i'),
  memoryoptimized: new RegExp(`^Standard_EC?[1-9]\\d{0,2}${features}_v[1-9]\\d?$`, 'i'),
};
const namespaceSkus = ['basic', 'standard', 'premium'];

/**
 * Checks the SKU of a PostgreSQL or MySQL flexible server that has a name and a tier.
 * Captured from Azure: the MySQL answer to an unknown name. Its wording for the tier and for PostgreSQL is an approximation.
 */
export function validateServerSku({ sku }, stored) {
  const invalid = parameter => envelopedError(400, 'InvalidParameterValue', `Invalid value given for parameter ${parameter}. Specify a valid parameter value.`);
  const family = Object.keys(serverSizes).find(key => serverSizes[key].test(sku.name));
  const newName = changes({ sku }, stored, 'sku.name');
  if (newName && !family) return invalid('Sku.Name');
  // The tier belongs to the size, so a new size needs a fitting tier.
  if (sku.tier == null || !newName && !changes({ sku }, stored, 'sku.tier')) return null;
  const tier = String(sku.tier).toLowerCase();
  return Object.hasOwn(serverSizes, tier) && (!family || family === tier) ? null : invalid('Sku.Tier');
}

/** Checks the SKU of a Service Bus or Event Hubs namespace. Captured from Azure: the answer to an unknown name. The others are approximations. */
export function validateNamespaceSku(resourceType, body, stored) {
  const { name, tier, capacity } = body.sku ?? {};
  const unknown = field => body.sku?.[field] && changes(body, stored, `sku.${field}`) && !namespaceSkus.includes(String(body.sku[field]).toLowerCase());
  if (unknown('name')) return envelopedError(400, 'ValidateResourceInfoFailedWithInvalidSkuName', `Sku name '${name}' is invalid`);
  if (unknown('tier')) return envelopedError(400, 'BadRequest', `Sku tier '${tier}' is invalid`);
  // Service Bus messaging units, from learn.microsoft.com/azure/templates/microsoft.servicebus/namespaces. Other tiers have none.
  const partitionsOf = ({ sku, properties }) => (/^premium$/i.test(sku?.name) ? properties?.premiumMessagingPartitions || 1 : null);
  const partitions = partitionsOf(body);
  if (resourceType === 'Microsoft.ServiceBus/namespaces' && partitions && capacity != null && ![1, 2, 4, 8, 16].includes(capacity / partitions)
    && (changes(body, stored, 'sku.capacity') || partitions !== partitionsOf(stored))) {
    return envelopedError(400, 'ValidateResourceInfoFailedWithSkuCapacityOutOfRange',
      `Namespace sku capacity '${capacity}' is out of range. Valid values are 1, 2, 4, 8 and 16 for each messaging partition`);
  }
  return null;
}
