import { appServiceError, envelopedError } from './provider-validation-support.mjs';

const webAppTiers = [[/^F1$/, 'Free'], [/^B[1-3]$/, 'Basic'], [/^S[1-3]$/, 'Standard'], [/^P[1-3]v2$/, 'PremiumV2'],
  [/^P[0-3]v3$/, 'PremiumV3'], [/^P[1-5]mv3$/, 'PremiumMV3'], [/^P[0-5]m?v4$/, 'PremiumV4']];

const workerCount = (value, limit) => Number.isInteger(value) && value >= 1 && value <= limit;

function planReadField(key, p, name) {
  return key === 'name' && p.name === name
    || ['numberOfWorkers', 'currentNumberOfWorkers'].includes(key) && p[key] === 1;
}

// Dedicated Linux plans run workers. Windows plans store metadata only.
function webAppPlan(body, name) {
  const sku = body.sku ?? {}, p = body.properties ?? {};
  // Azure reads SKU names and tiers without regard to case; the Azure CLI sends them in upper case.
  const tier = webAppTiers.find(([pattern]) => new RegExp(pattern.source, 'i').test(String(sku.name ?? '')))?.[1];
  const given = sku.tier === undefined ? undefined : String(sku.tier).toLowerCase();
  if (!tier || (given !== undefined && given !== tier.toLowerCase() && !(tier === 'PremiumV3' && given === 'premium0v3'))) return false;
  const defaultWindows = p.reserved === false || (p.reserved === undefined && tier !== 'Free');
  const kind = body.kind === undefined && defaultWindows ? 'app' : String(body.kind ?? '').toLowerCase();
  const platform = p.reserved === true && ['', 'linux', 'app,linux'].includes(kind) ? 'linux'
    : [undefined, false].includes(p.reserved) && ['app', 'windows'].includes(kind) ? 'windows' : null;
  return Boolean(platform) && (sku.capacity === undefined || workerCount(sku.capacity, tier === 'Free' ? 1 : 30))
    && [undefined, false].includes(p.zoneRedundant) && [undefined, false].includes(p.perSiteScaling)
    && [undefined, false].includes(p.elasticScaleEnabled) && [undefined, false].includes(p.hyperV)
    && (p.maximumElasticWorkerCount === undefined || Number.isInteger(p.maximumElasticWorkerCount) && p.maximumElasticWorkerCount >= 1)
    && Object.keys(p).every(key => ['reserved', 'zoneRedundant', 'perSiteScaling', 'maximumElasticWorkerCount', 'elasticScaleEnabled', 'hyperV'].includes(key)
      || tier !== 'Free' && key === 'provisioningState' && ['Creating', 'Ready', 'Succeeded'].includes(p[key])
      || sku.name === 'P0v3' && planReadField(key, p, name));
}

// Plan metadata support does not provide compute, scaling, quota or network isolation.
export function validateWebPlan(body, name) {
  const sku = body.sku ?? {};
  if (sku.name != null && typeof sku.name !== 'string' || typeof sku.name === 'string' && !/^(F1|D1|B[1-3]|S[1-3]|P[1-3]|P[0-5]m?v[234]|EP[1-3]|I[1-6](m?v2)?|Y1|FC1|WS[1-3])$/i.test(sku.name)) {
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
  if (webAppPlan(body, name)) return null;
  const elastic = sku.tier === 'ElasticPremium' && (p.reserved === true
    ? body.kind === 'elastic' && sku.name === 'EP1'
    : [undefined, false].includes(p.reserved) && ['EP1', 'EP2', 'EP3'].includes(sku.name)
      && (body.kind === 'elastic' || body.kind === 'app' && p.name === name || body.kind === undefined && body.reserved === undefined));
  const supported = (elastic || p.reserved === true && sku.name === 'P0v3' && ['PremiumV3', 'Premium0V3'].includes(sku.tier) && body.kind === 'linux')
    && (elastic ? workerCount(sku.capacity, 20) : sku.capacity === 1)
    && [undefined, false].includes(p.zoneRedundant) && [undefined, false].includes(p.perSiteScaling)
    && (p.maximumElasticWorkerCount === undefined || workerCount(p.maximumElasticWorkerCount, elastic ? 100 : 1))
    && [undefined, elastic].includes(p.elasticScaleEnabled)
    && (p.asyncScalingEnabled === undefined || typeof p.asyncScalingEnabled === 'boolean')
    && Object.keys(p).every(key => ['reserved', 'zoneRedundant', 'perSiteScaling', 'maximumElasticWorkerCount', 'elasticScaleEnabled', 'asyncScalingEnabled'].includes(key)
      || elastic && (planReadField(key, p, name)
        || key === 'provisioningState' && ['Creating', 'Ready', 'Succeeded'].includes(p[key])));
  // A plan can be written back as it was read, with these fields in their own types.
  if (elastic && (body.reserved != null && typeof body.reserved !== 'boolean'
    || ['family', 'size'].some(key => sku[key] != null && typeof sku[key] !== 'string'))) {
    return envelopedError(400, 'BadRequest', 'The plan has a field of the wrong type.');
  }
  if (!supported) return envelopedError(501, 'GlobalStackUnsupportedAppServicePlan',
    'This plan configuration is unsupported locally. Zones and per site scaling are unavailable.');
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
