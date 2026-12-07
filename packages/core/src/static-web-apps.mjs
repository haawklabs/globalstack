import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

export const staticSiteSkus = ['Free', 'Standard'];
export const productionEnvironment = 'default';

// Free and Standard plan quotas from the published Static Web Apps limits.
export const staticSitePlanLimits = {
  Free: { customDomains: 2, stagingEnvironments: 3, appSizeBytes: 250 * 1024 * 1024, linkedBackends: false },
  Standard: { customDomains: 5, stagingEnvironments: 10, appSizeBytes: 500 * 1024 * 1024, linkedBackends: true },
};

const adjectives = ['gentle', 'happy', 'lively', 'proud', 'calm', 'brave', 'polite', 'witty', 'mango', 'nice', 'white', 'jolly'];
const nouns = ['river', 'sea', 'moss', 'pebble', 'sky', 'meadow', 'forest', 'dune', 'field', 'rock', 'bay', 'cliff'];

const states = new WeakMap();

function stateFor(store) {
  if (!states.has(store)) states.set(store, { tokens: new Map(), users: new Map() });
  return states.get(store);
}

export function canonicalSkuName(name) {
  return staticSiteSkus.find(sku => sku.toLowerCase() === String(name ?? '').toLowerCase()) ?? null;
}

export function planLimits(site) {
  return staticSitePlanLimits[canonicalSkuName(site?.sku?.name) ?? 'Free'];
}

export function generateDefaultHostname() {
  const pick = list => list[randomInt(list.length)];
  return `${pick(adjectives)}-${pick(nouns)}-0${randomBytes(4).toString('hex')}.azurestaticapps.net`;
}

export function locationSlug(location) {
  return String(location ?? 'westus2').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function environmentHostname(site, environment) {
  const base = site.properties.defaultHostname;
  if (environment === productionEnvironment) return base;
  const [label, ...rest] = base.split('.');
  return [`${label}-${environment}`, locationSlug(site.location), ...rest].join('.');
}

export function issueDeploymentToken(store, siteId) {
  const token = `${randomBytes(32).toString('hex')}-${randomBytes(4).toString('hex')}`;
  stateFor(store).tokens.set(siteId.toLowerCase(), token);
  return token;
}

export function deploymentToken(store, siteId) {
  return stateFor(store).tokens.get(siteId.toLowerCase()) ?? null;
}

export function siteIdForToken(store, token) {
  if (!token) return null;
  const supplied = Buffer.from(token);
  for (const [id, value] of stateFor(store).tokens) {
    const expected = Buffer.from(value);
    if (expected.length === supplied.length && timingSafeEqual(expected, supplied)) return id;
  }
  return null;
}

export function forgetStaticSite(store, siteId) {
  const state = stateFor(store);
  state.tokens.delete(siteId.toLowerCase());
  state.users.delete(siteId.toLowerCase());
}

export function staticSiteUserId(siteId, provider, userDetails) {
  return createHash('sha256').update(`globalstack:staticsites:user:${siteId.toLowerCase()}:${provider.toLowerCase()}:${String(userDetails).toLowerCase()}`)
    .digest('hex').slice(0, 32);
}

// Users with custom roles, keyed by provider and user name, as invitations record them.
export function staticSiteUsers(store, siteId) {
  const state = stateFor(store);
  const key = siteId.toLowerCase();
  if (!state.users.has(key)) state.users.set(key, new Map());
  return state.users.get(key);
}

export function parseRoles(value) {
  return String(value ?? '').split(',').map(role => role.trim()).filter(Boolean);
}
