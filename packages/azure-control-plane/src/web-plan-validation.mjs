import { appServiceError, envelopedError } from './provider-validation-support.mjs';

const webAppTiers = [[/^F1$/, 'Free'], [/^B[1-3]$/, 'Basic'], [/^S[1-3]$/, 'Standard'], [/^P[1-3]v2$/, 'PremiumV2'],
  [/^P[0-3]v3$/, 'PremiumV3'], [/^P[1-5]mv3$/, 'PremiumMV3'], [/^P[0-5]m?v4$/, 'PremiumV4']];

// Single-instance dedicated plans for web apps: Linux (reserved true; kind linux, app,linux or omitted) runs workers, and an explicit
// Windows plan (kind app or windows) is stored as a record for Windows web app records.
function webAppPlan(body) {
  const sku = body.sku ?? {}, p = body.properties ?? {};
  // Azure reads SKU names and tiers without regard to case; the Azure CLI sends them in upper case.
  const tier = webAppTiers.find(([pattern]) => new RegExp(pattern.source, 'i').test(String(sku.name ?? '')))?.[1];
  const given = sku.tier === undefined ? undefined : String(sku.tier).toLowerCase();
  if (!tier || (given !== undefined && given !== tier.toLowerCase() && !(tier === 'PremiumV3' && given === 'premium0v3'))) return false;
  const kind = String(body.kind ?? '').toLowerCase();
  const platform = p.reserved === true && ['', 'linux', 'app,linux'].includes(kind) ? 'linux'
    : [undefined, false].includes(p.reserved) && ['app', 'windows'].includes(kind) ? 'windows' : null;
  return Boolean(platform) && [undefined, 1].includes(sku.capacity)
    && [undefined, false].includes(p.zoneRedundant) && [undefined, false].includes(p.perSiteScaling)
    && [undefined, false].includes(p.elasticScaleEnabled) && [undefined, false].includes(p.hyperV)
    && (p.maximumElasticWorkerCount === undefined || Number.isInteger(p.maximumElasticWorkerCount) && p.maximumElasticWorkerCount >= 1)
    && Object.keys(p).every(key => ['reserved', 'zoneRedundant', 'perSiteScaling', 'maximumElasticWorkerCount', 'elasticScaleEnabled', 'hyperV'].includes(key));
}

// Plan metadata support does not provide compute, scaling, quota or network isolation.
export function validateWebPlan(body) {
  const sku = body.sku ?? {};
  if (typeof sku.name === 'string' && !/^(F1|D1|B[1-3]|S[1-3]|P[1-3]|P[0-5]m?v[234]|EP[1-3]|I[1-6](m?v2)?|Y1|FC1|WS[1-3])$/i.test(sku.name)) {
    const result = appServiceError(400, 'BadRequest', 'The parameter SKU.Name has an invalid value.');
    result.body.Details.push({ ErrorEntity: { MessageTemplate: 'The parameter {0} has an invalid value.',
      Parameters: ['SKU.Name'], Code: 'BadRequest', Message: result.body.Message } });
    return result;
  }
  const p = body.properties ?? {};
  if (p.asyncScalingEnabled === true && (sku.name?.toUpperCase().startsWith('EP') || p.elasticScaleEnabled === true)) {
    return envelopedError(501, 'GlobalStackUnsupportedAsyncElasticScaling',
      'Asynchronous scaling with elastic scaling is unsupported. Azure rejected this combination in a captured deployment; its direct provider error contract has not been verified.');
  }
  if (webAppPlan(body)) return null;
  const supported = (sku.name === 'P0v3' && ['PremiumV3', 'Premium0V3'].includes(sku.tier) && body.kind === 'linux'
      || sku.name === 'EP1' && sku.tier === 'ElasticPremium' && body.kind === 'elastic')
    && p.reserved === true && sku.capacity === 1
    && [undefined, false].includes(p.zoneRedundant) && [undefined, false].includes(p.perSiteScaling)
    && [undefined, 1].includes(p.maximumElasticWorkerCount)
    && [undefined, sku.name === 'EP1'].includes(p.elasticScaleEnabled)
    && (p.asyncScalingEnabled === undefined || typeof p.asyncScalingEnabled === 'boolean')
    && Object.keys(p).every(key => ['reserved', 'zoneRedundant', 'perSiteScaling', 'maximumElasticWorkerCount', 'elasticScaleEnabled', 'asyncScalingEnabled'].includes(key));
  if (!supported) return envelopedError(501, 'GlobalStackUnsupportedAppServicePlan',
    'Supported local plan metadata is Y1 Dynamic, or single-instance Linux P0v3/EP1 without zones or per-site scaling. Other configurations are not implemented.');
  return null;
}

// ARM validation accepts numeric sizes in several families before the PUT
// checks availability. Leave complex plans to the existing provider checks.
export function preflightWebPlanSku({ apiVersion, body }) {
  const { sku, properties = {}, kind } = body;
  if (apiVersion !== '2023-12-01' || typeof sku?.name !== 'string' || !sku.name
    || Object.keys(sku).length !== 1 || !properties || typeof properties !== 'object' || Array.isArray(properties)
    || Object.keys(properties).some(key => key !== 'reserved')
    || !(kind === 'linux' && properties.reserved === true || kind == null && properties.reserved == null)) {
    return null;
  }
  const name = sku.name.toUpperCase();
  if (kind == null && !name.startsWith('I')) return null;
  if (/^D\d+$/.test(name)) {
    return { error: { code: 'ValidationForResourceFailed', message: 'Hosting plan validation failed.',
      details: [{ code: 'InvalidSkusForLinux', message: 'Shared plans do not support Linux.' }] } };
  }
  if (/^(?:[BFSPIY]|FC)\d+$/.test(name) || /^(?:EP[1-3]|WS[1-3]|I[1-6]V2|I[1-7]MV2)$/.test(name)) {
    return { error: null };
  }
  // Azure omits the nested code for malformed Isolated and dedicated worker sizes.
  const message = 'The hosting plan SKU name is invalid.';
  if (/^(?:I|EP|WS)/.test(name)) return { error: { message } };
  if (/^P\dM?V[234]$/.test(name)) {
    return webAppTiers.some(([pattern]) => new RegExp(pattern.source, 'i').test(name)) ? null : { error: { message } };
  }
  return { error: { code: 'BadRequest', message } };
}
