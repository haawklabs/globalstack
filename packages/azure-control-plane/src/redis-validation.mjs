import { templateIdentityFlags } from './template-identity.mjs';
import { changes } from './documented-values.mjs';
import { hasDeferredExpression, isDeferredArmReference } from './server-support.mjs';

// Microsoft.Cache/redisEnterprise 2025-04-01. Regional capacity is dynamic.
const tiers = new Set([
  'Enterprise_E1', 'Enterprise_E5', 'Enterprise_E10', 'Enterprise_E20', 'Enterprise_E50',
  'Enterprise_E100', 'Enterprise_E200', 'Enterprise_E400',
  'EnterpriseFlash_F300', 'EnterpriseFlash_F700', 'EnterpriseFlash_F1500',
  ...[0, 1, 3, 5, 10, 20, 50, 100, 150, 250, 350, 500, 700, 1000].map(n => `Balanced_B${n}`),
  ...[10, 20, 50, 100, 150, 250, 350, 500, 700, 1000, 1500, 2000].map(n => `MemoryOptimized_M${n}`),
  ...[3, 5, 10, 20, 50, 100, 150, 250, 350, 500, 700].map(n => `ComputeOptimized_X${n}`),
  ...[250, 500, 700, 1000, 1500, 2000, 4500].map(n => `FlashOptimized_A${n}`),
]);
const deferred = value => isDeferredArmReference(value) || (typeof value === 'string' && hasDeferredExpression(value));
const badRequest = message => ({ code: 'BadRequest', message });

export function redisPreflight({ body, providerRoute, zones }, stored, exists) {
  const { sku, properties, identity } = body;
  const name = providerRoute.typePath.split('/').at(-1);
  if (!/^[a-z0-9-]{1,55}$/i.test(name) || name.startsWith('-') || name.endsWith('-') || name.includes('--')) {
    return { code: 'InvalidResourceName', message: 'Invalid Redis cluster name.' };
  }
  if (identity != null && !deferred(identity) && !deferred(identity.type)) {
    const flags = templateIdentityFlags(identity);
    if (flags === 0) return badRequest('Specify a Redis identity type.');
    if ((flags & 2) !== 0 && !deferred(identity.userAssignedIdentities) && !Object.keys(identity.userAssignedIdentities ?? {}).length) {
      return { code: 'ManagedIdentityException', message: 'Specify a user-assigned identity.' };
    }
  }
  if (deferred(sku) || deferred(sku?.name)) return null;
  if (!tiers.has(sku?.name) && (!sku?.name || changes(body, stored, 'sku.name'))) return { code: 'InvalidRequestBody', message: 'Specify a valid Redis SKU.' };
  if (sku.name.startsWith('Enterprise')) {
    // Azure still accepts the largest tiers at preflight. Existing clusters can be updated.
    if (!exists && !['Enterprise_E400', 'EnterpriseFlash_F1500'].includes(sku.name)) {
      return badRequest('Creation of new Redis Enterprise clusters is retired. Use Azure Managed Redis.');
    }
    return null;
  }
  if (sku.capacity != null && !deferred(sku.capacity)) return badRequest('Managed Redis does not accept SKU capacity.');
  if (zones != null && !deferred(zones)) return badRequest('Managed Redis manages availability zones automatically.');
  const { minimumTlsVersion, publicNetworkAccess } = properties ?? {};
  if (minimumTlsVersion != null && !deferred(minimumTlsVersion) && minimumTlsVersion !== '1.2') {
    return badRequest('Managed Redis requires TLS 1.2.');
  }
  if (publicNetworkAccess != null && !deferred(publicNetworkAccess)) {
    return badRequest('Managed Redis does not accept publicNetworkAccess in this API version.');
  }
  return null;
}
