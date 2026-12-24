import { validVaultName } from './key-vault-management.mjs';
import { hasDeferredExpression, isDeferredArmReference } from './server-support.mjs';

const deferred = value => isDeferredArmReference(value) || (typeof value === 'string' && hasDeferredExpression(value));
const bad = message => ({ code: 'BadRequest', message });
const guid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function invalidAdmin(id) {
  return !deferred(id) && (typeof id !== 'string' || !guid.test(id) || id === '00000000-0000-0000-0000-000000000000');
}

function invalidChoice(value, choices) {
  return value != null && !deferred(value) && (typeof value !== 'string' || !choices.includes(value.toLowerCase()));
}

const customFamilies = new Map([['custom_b6', 'b'], ['custom_b32', 'b'], ['custom_c10', 'c'], ['custom_c42', 'c']]);

function checkSku(sku) {
  if (deferred(sku)) return null;
  if (sku?.name == null || sku.family == null) return bad('Managed HSM requires a SKU name and family.');
  const family = typeof sku.name === 'string' && customFamilies.get(sku.name.toLowerCase());
  if (family) {
    if (invalidChoice(sku.family, [family])) return bad('Invalid Managed HSM SKU family.');
    return { unsupported: 'High-capacity Managed HSM validation depends on subscription feature registration.' };
  }
  if (invalidChoice(sku.name, ['standard_b1']) || invalidChoice(sku.family, deferred(sku.name) ? ['b', 'c'] : ['b'])) {
    return bad('Invalid Managed HSM SKU.');
  }
  return null;
}

export function managedHsmPreflight({ providerRoute, body }) {
  const name = providerRoute.typePath.split('/').at(-1);
  if (!validVaultName(name)) return { code: 'ManagedHsmNameNotValid', message: 'Invalid Managed HSM name.' };
  const skuError = checkSku(body.sku);
  if (skuError) return skuError;
  const properties = body.properties;
  if (deferred(properties)) return null;
  if (properties?.tenantId == null) return bad('Managed HSM requires a tenant ID.');
  const admins = properties.initialAdminObjectIds;
  if (!deferred(admins) && (!Array.isArray(admins) || admins.length === 0 || admins.some(invalidAdmin))) {
    return bad('Provide at least one initial administrator and use valid object IDs.');
  }
  const days = properties.softDeleteRetentionInDays;
  if (!deferred(days) && (typeof days === 'number' || typeof days === 'string') && (Number(days) < 7 || Number(days) > 90)) {
    return bad('Soft delete retention must be between 7 and 90 days.');
  }
  if (invalidChoice(properties.publicNetworkAccess, ['enabled', 'disabled'])) return bad('Invalid public network access.');
  const acl = properties.networkAcls;
  if (invalidChoice(acl?.defaultAction, ['allow', 'deny']) || invalidChoice(acl?.bypass, ['azureservices', 'none'])) {
    return bad('Invalid Managed HSM network ACL.');
  }
  if (Array.isArray(acl?.ipRules) && acl.ipRules.some(rule => rule && typeof rule === 'object' && !deferred(rule))) {
    return bad('Managed HSM does not support IP rules.');
  }
  return null;
}
