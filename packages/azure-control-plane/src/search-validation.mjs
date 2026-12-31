import { changes, searchTiers } from './documented-values.mjs';
import { hasDeferredExpression, isDeferredArmReference } from './server-support.mjs';

// Azure Search Management 2025-05-01 service-name contract. Used before mutation
// and by ARM preflight so the same invalid name cannot pass through another route.
export function validateSearchServiceName(name) {
  if (typeof name === 'string' && /^(?=.{2,60}$)[a-z0-9][a-z0-9]+(-[a-z0-9]+)*$/.test(name)) return null;
  return {
    code: 'InvalidServiceName',
    message: `Service name '${name}' is invalid: Service name must only contain lowercase letters, digits or dashes, cannot start or end with or contain consecutive dashes and is limited to 60 characters.`,
  };
}

// The expansion pass preserves reference() expressions as text until deployment.
const deferred = value => isDeferredArmReference(value) || (typeof value === 'string' && hasDeferredExpression(value));

// Search validates SKU names case-sensitively but accepts mixed-case hosting modes.
export function validateSearchPreflight(body, stored) {
  const { sku, properties } = body;
  if (sku == null) return { code: 'BadRequest', message: 'A Search service requires a SKU.' };
  const deferredTier = deferred(sku.name) || deferred(sku);
  if (!deferredTier && !searchTiers.includes(sku.name) && (!sku.name || changes(body, stored, 'sku.name'))) return { code: 'InvalidSkuName', message: 'Invalid Search service SKU.' };
  if (sku.name === 'free' && /^disabled$/i.test(properties?.publicNetworkAccess)) {
    return { code: 'BadRequest', message: 'Free Search services require public network access.' };
  }
  const mode = properties?.hostingMode;
  if (mode == null || deferred(mode) || mode === '' || /^default$/i.test(mode)) return null;
  if (!/^highDensity$/i.test(mode)) return { code: 'InvalidHostingMode', message: 'Unknown Search hosting mode.' };
  if (!deferredTier && sku.name !== 'standard3') {
    return { code: 'UnsupportedHostingMode', message: 'High density hosting requires the standard3 SKU.' };
  }
  return null;
}
