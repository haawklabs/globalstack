import { isDeepStrictEqual } from 'node:util';
import { appServicePublishingCredentials, connectionStringTypes, isWebAppKind, swapSiteConfigs, webAppHostNames } from '../../core/src/app-service-sites.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { appServiceError, envelopedError } from './provider-validation-support.mjs';
import { serverFarmRouteFromId } from './server-support.mjs';

const lower = value => String(value ?? '').toLowerCase();
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const badRequest = message => appServiceError(400, 'BadRequest', message);
const functionsOnlyPlan = /^(Y1|EP[1-3]|FC1|WS[1-3])$/i;

/** Answers `checknameavailability` for site names, which are unique across the whole emulator. */
export function siteNameAvailability(store, body) {
  const type = lower(body?.type);
  if (!['microsoft.web/sites', 'site'].includes(type)) {
    return badRequest(`Availability check is not supported for resource type ${body?.type ?? body?.name ?? ''}`);
  }
  const name = String(body?.name ?? '');
  if (!/^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$/i.test(name)) {
    return { status: 200, body: { nameAvailable: false, reason: 'Invalid',
      message: 'Site names only allow alphanumeric characters and hyphens, cannot start or end in a hyphen, and must be less than 64 chars.' } };
  }
  const taken = [...store.resources.values()].some(resource => lower(resource.type) === 'microsoft.web/sites' && lower(resource.name) === lower(name));
  return { status: 200, body: taken
    ? { nameAvailable: false, reason: 'AlreadyExists', message: `Hostname '${name}' already exists. Please select a different name.` }
    : { nameAvailable: true, reason: '', message: '' } };
}

export function serverFarmFor(store, serverFarmId) {
  const route = serverFarmRouteFromId(serverFarmId);
  if (!route) return null;
  return store.resources.get(`/subscriptions/${route.subscriptionId}/resourceGroups/${route.resourceGroupName}/providers/Microsoft.Web/${route.typePath}`.toLowerCase()) ?? null;
}

export function planIsLinux(plan) {
  return plan?.properties?.reserved === true || lower(plan?.kind).split(',').some(part => part.trim() === 'linux');
}

function planTier(plan) {
  const name = String(plan?.sku?.name ?? '');
  if (plan?.sku?.tier) return plan.sku.tier;
  if (/^F/i.test(name)) return 'Free';
  if (/^D/i.test(name)) return 'Shared';
  if (/^B/i.test(name)) return 'Basic';
  if (/^S/i.test(name)) return 'Standard';
  return 'Premium';
}

function slotLimit(plan) {
  const name = String(plan?.sku?.name ?? '');
  if (/^(F|D|B)/i.test(name)) return 0;
  if (/^S/i.test(name)) return 5;
  return 20;
}

export function preserveSiteSettings(config, stored, webApp) {
  // A client can send back the null placeholders from a GET. Empty arrays explicitly clear the settings.
  for (const key of ['appSettings', 'connectionStrings']) {
    if (config[key] != null) continue;
    // A list that an earlier version stored malformed is not carried over, as before.
    if (stored?.[key] != null && (webApp === undefined || !validateSiteSettings({ [key]: stored[key] }, webApp))) config[key] = stored[key]; else delete config[key];
  }
}

export function validateSiteSettings(config, webApp = false) {
  if (!object(config)) return badRequest('The parameter SiteConfig has an invalid value.');
  for (const key of ['appSettings', 'connectionStrings']) {
    if (config[key] != null && !(Array.isArray(config[key]) && config[key].every(object))) {
      return badRequest(`The parameter ${key} has an invalid value.`);
    }
  }
  if (!webApp) return null;
  if (config.appSettings && !config.appSettings.every(item => typeof item.name === 'string' && item.name.length > 0 && typeof item.value === 'string')) {
    return badRequest('The parameter AppSettings has an invalid value.');
  }
  if (config.appSettings && new Set(config.appSettings.map(item => lower(item.name))).size !== config.appSettings.length) {
    return badRequest('The parameter AppSettings has duplicate names.');
  }
  if (config.connectionStrings && !config.connectionStrings.every(item => typeof item.name === 'string' && item.name.length > 0
    && typeof item.connectionString === 'string' && (item.type == null
      || typeof item.type === 'string' && connectionStringTypes.some(type => lower(type) === lower(item.type))))) {
    return badRequest('The parameter ConnectionStrings has an invalid value.');
  }
  return null;
}

export function validateSiteConfig(config) {
  if (config === undefined || config === null) return null;
  if (!object(config)) return badRequest('The parameter SiteConfig has an invalid value.');
  if (config.linuxFxVersion !== undefined && config.linuxFxVersion !== null && config.linuxFxVersion !== ''
    && !(typeof config.linuxFxVersion === 'string' && /^[A-Za-z]+\|\S+$/.test(config.linuxFxVersion.trim()))) {
    return badRequest('The parameter LinuxFxVersion has an invalid value.');
  }
  const error = validateSiteSettings(config, true);
  if (error) return error;
  if (config.healthCheckPath !== undefined && config.healthCheckPath !== null && config.healthCheckPath !== ''
    && !(typeof config.healthCheckPath === 'string' && /^\/(?![/\\])/.test(config.healthCheckPath))) {
    return badRequest('The parameter HealthCheckPath has an invalid value.');
  }
  for (const key of ['alwaysOn', 'http20Enabled']) {
    if (config[key] !== undefined && config[key] !== null && typeof config[key] !== 'boolean') return badRequest(`The parameter ${key} has an invalid value.`);
  }
  if (config.appCommandLine !== undefined && config.appCommandLine !== null && typeof config.appCommandLine !== 'string') {
    return badRequest('The parameter AppCommandLine has an invalid value.');
  }
  return null;
}

// Web app (kind app...) site and slot payloads. Plan compatibility checks are local rules, not captured Azure errors.
export function validateWebAppSite(body, { serverFarm = null, referencesExistingServerFarm = Boolean(serverFarm) } = {}) {
  const p = body.properties;
  if (typeof p?.serverFarmId !== 'string' || !p.serverFarmId.trim()) return envelopedError(400, 'ValidationError', 'Web app resources require properties.serverFarmId.');
  if (Object.hasOwn(p, 'httpsOnly') && typeof p.httpsOnly !== 'boolean') {
    return envelopedError(400, 'ValidationError', 'Web app properties.httpsOnly must be a boolean when provided.');
  }
  const configError = validateSiteConfig(p.siteConfig);
  if (configError) return configError;
  if (!referencesExistingServerFarm) {
    return appServiceError(404, 'NotFound', `Cannot find serverFarm with name ${p.serverFarmId.split('/').filter(Boolean).at(-1)}.`);
  }
  if (serverFarm && functionsOnlyPlan.test(serverFarm.sku?.name ?? '')) {
    return badRequest('Web apps cannot be hosted on a Consumption, Flex Consumption, Elastic Premium or Workflow Standard plan.');
  }
  const linux = lower(body.kind).split(',').map(part => part.trim()).includes('linux');
  if (serverFarm && linux !== planIsLinux(serverFarm)) {
    return badRequest(linux ? 'A Linux web app requires a Linux App Service plan (properties.reserved true).'
      : 'A Windows web app cannot be hosted on a Linux App Service plan.');
  }
  return null;
}

/** Fills slot defaults from the production site and applies the plan's slot rules. Returns { body } or { error }. */
export function prepareSlotPut(store, providerRoute, body) {
  const [, app, , slot] = providerRoute.typePath.split('/');
  const siteId = `/subscriptions/${providerRoute.subscriptionId}/resourceGroups/${providerRoute.resourceGroupName}/providers/Microsoft.Web/sites/${app}`;
  const site = store.resources.get(siteId.toLowerCase());
  if (!site) {
    return { error: envelopedError(404, 'ParentResourceNotFound', `Can not perform requested operation on nested resource. Parent resource '${app}' not found.`) };
  }
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,58}[A-Za-z0-9])?$/.test(slot) || lower(slot) === 'production') {
    return { error: badRequest(`The slot name '${slot}' is invalid.`) };
  }
  const merged = { ...body, location: body.location ?? site.location, kind: body.kind ?? site.kind,
    properties: { ...(body.properties ?? {}), serverFarmId: body.properties?.serverFarmId ?? site.properties?.serverFarmId } };
  if (lower(merged.properties.serverFarmId) !== lower(site.properties?.serverFarmId)) {
    return { error: badRequest('A deployment slot must use the App Service plan of its production site.') };
  }
  if (!isWebAppKind(merged.kind)) return { body: merged };
  const plan = serverFarmFor(store, merged.properties.serverFarmId);
  const slotId = `${siteId}/slots/${slot}`.toLowerCase();
  const existing = [...store.resources.values()].filter(item => item.type === 'Microsoft.Web/sites/slots' && lower(item.id).startsWith(`${siteId.toLowerCase()}/slots/`));
  if (plan && !existing.some(item => lower(item.id) === slotId) && existing.length >= slotLimit(plan)) {
    return { error: appServiceError(409, 'Conflict', `Cannot complete the operation because the site will exceed the number of slots allowed for the '${planTier(plan)}' SKU.`) };
  }
  const error = validateWebAppSite(merged, { serverFarm: plan, referencesExistingServerFarm: Boolean(plan) });
  return error ? { error } : { body: merged };
}

function configResource(target, name, properties) {
  return { id: `${target.id}/config/${name}`, name, type: `${target.type}/config`, location: target.location, properties };
}

function settingsDictionary(target) {
  const properties = {};
  for (const item of target.properties?.siteConfig?.appSettings ?? []) properties[item.name] = item.value;
  return properties;
}

function connectionDictionary(target) {
  const properties = {};
  for (const item of target.properties?.siteConfig?.connectionStrings ?? []) properties[item.name] = { value: item.connectionString, type: item.type ?? 'Custom' };
  return properties;
}

const ok = body => ({ status: 200, body });

function webAppTarget(store, providerRoute) {
  if (providerRoute.providerNamespace.toLowerCase() !== 'microsoft.web') return null;
  const parts = providerRoute.typePath.split('/');
  if (lower(parts[0]) !== 'sites' || parts.length < 3) return null;
  const slotted = lower(parts[2]) === 'slots' && parts.length >= 4;
  const targetPath = slotted ? parts.slice(0, 4).join('/') : parts.slice(0, 2).join('/');
  const rest = parts.slice(slotted ? 4 : 2).map(lower);
  const base = `/subscriptions/${providerRoute.subscriptionId}/resourceGroups/${providerRoute.resourceGroupName}/providers/Microsoft.Web`;
  return { parts, slotted, targetPath, rest, base, targetRoute: { ...providerRoute, typePath: targetPath },
    target: store.resources.get(`${base}/${targetPath}`.toLowerCase()), site: store.resources.get(`${base}/sites/${parts[1]}`.toLowerCase()) };
}

/** The body as policy has to see it: a site or config/web write keeps the stored lists that it leaves out or sends as null. */
export function withKeptSiteSettings(store, providerRoute, body) {
  const route = object(body?.properties) && providerRoute.providerNamespace.toLowerCase() === 'microsoft.web' && /^sites\//i.test(providerRoute.typePath)
    ? webAppTarget(store, { ...providerRoute, typePath: providerRoute.typePath.split('/').length === 2 ? `${providerRoute.typePath}/` : providerRoute.typePath }) : null;
  if (!route) return body;
  const { target, slotted, site } = route, rest = route.rest.filter(Boolean).join('/');
  if (rest === '') {
    if (!object(body.properties.siteConfig)) return body;
    const siteConfig = { ...body.properties.siteConfig };
    preserveSiteSettings(siteConfig, target?.properties?.siteConfig);
    return { ...body, properties: { ...body.properties, siteConfig } };
  }
  if (rest !== 'config/web') return body;
  const stored = slotted || isWebAppKind(site?.kind) ? target?.properties?.siteConfig
    : target && store.resources.get(`${target.id}/config/web`.toLowerCase())?.properties;
  const properties = { ...body.properties };
  preserveSiteSettings(properties, stored);
  return { ...body, properties };
}

/** Takes out again what withKeptSiteSettings added, unless a policy changed it. The write restores those lists itself. */
export function withoutKeptSiteSettings(body, sent, seen) {
  if (!object(body?.properties)) return body;
  const lists = ['appSettings', 'connectionStrings'];
  const strip = (now, before, view) => ({ ...Object.fromEntries(Object.entries(now).filter(([key, value]) =>
    !lists.includes(key) || before?.[key] != null || view?.[key] == null || !isDeepStrictEqual(value, view[key]))),
  // A list that a policy took out is cleared, not kept.
  ...Object.fromEntries(lists.filter(key => view?.[key] != null && now[key] == null).map(key => [key, []])) });
  const properties = strip(body.properties, sent?.properties, seen?.properties);
  if (object(properties.siteConfig)) properties.siteConfig = strip(properties.siteConfig, sent?.properties?.siteConfig, seen?.properties?.siteConfig);
  return { ...body, properties };
}

const configWrites = new Set(['appsettings', 'connectionstrings', 'web', 'slotconfignames']);
// Config documents shared by web apps and Function Apps.
const sharedSiteConfig = new Set(['connectionstrings', 'publishingcredentials', 'slotconfignames']);
const missing = (providerRoute, targetPath) => ({ status: 404, body: { error: { code: 'ResourceNotFound',
  message: `The Resource 'Microsoft.Web/${targetPath}' under resource group '${providerRoute.resourceGroupName}' was not found.` } } });

/**
 * Applies a config write (appsettings, connectionstrings, web, slotConfigNames) to a web app or slot record and resyncs it.
 * Used by direct ARM calls and by template deployments of Microsoft.Web/sites/config. Returns null for other routes.
 */
export function applyWebAppConfigWrite({ store, providerRoute, method, body, apiVersion, onResourcePut }) {
  const route = webAppTarget(store, providerRoute);
  if (!route || route.rest.length !== 2 || route.rest[0] !== 'config' || !configWrites.has(route.rest[1]) || !['PUT', 'PATCH'].includes(method)) return null;
  const { target, site, slotted, rest, parts, targetRoute } = route;
  if (!slotted && !isWebAppKind(site?.kind) && !sharedSiteConfig.has(rest[1])) {
    if (rest[1] !== 'web') return null;
    if (!target) return missing(providerRoute, route.targetPath);
    if (!object(body?.properties)) return badRequest('The parameter SiteConfig has an invalid value.');
    const stored = store.resources.get((target.id + '/config/web').toLowerCase());
    const error = validateSiteSettings(body.properties);
    if (!error) preserveSiteSettings(body.properties, stored?.properties, false);
    return error;
  }
  if (!target) return missing(providerRoute, route.targetPath);
  const name = rest[1], config = target.properties?.siteConfig ?? {};
  const update = (siteConfig, sent = siteConfig) => {
    const error = validateSiteConfig(sent);
    if (error) return error;
    store.change(target, { properties: { ...target.properties, siteConfig } });
    if (typeof onResourcePut === 'function') onResourcePut({ store, providerRoute: targetRoute, resourceType: target.type, body: target, apiVersion, resource: structuredClone(target) });
    return null;
  };
  if (name === 'appsettings' && method === 'PUT') {
    if (!object(body?.properties) || !Object.values(body.properties).every(value => typeof value === 'string')) {
      return badRequest('Application settings must be a dictionary of string values.');
    }
    return update({ ...config, appSettings: Object.entries(body.properties).map(([key, value]) => ({ name: key, value })) })
      ?? ok(configResource(target, 'appsettings', settingsDictionary(target)));
  }
  if (name === 'connectionstrings' && method === 'PUT') {
    if (!object(body?.properties) || !Object.values(body.properties).every(value => object(value) && typeof value.value === 'string')) {
      return badRequest('Connection strings must map names to { value, type }.');
    }
    return update({ ...config, connectionStrings: Object.entries(body.properties)
      .map(([key, value]) => ({ name: key, connectionString: value.value, type: value.type ?? 'Custom' })) })
      ?? ok(configResource(target, 'connectionstrings', connectionDictionary(target)));
  }
  if (name === 'web') {
    if (!object(body?.properties)) return badRequest('The parameter SiteConfig has an invalid value.');
    const { appSettings, connectionStrings } = body.properties;
    const next = { ...(method === 'PATCH' ? config : {}), ...body.properties, appSettings, connectionStrings };
    preserveSiteSettings(next, config, isWebAppKind(target.kind));
    // Only the lists that were sent are checked here.
    return update(next, { ...next, appSettings, connectionStrings }) ?? ok(configResource(target, 'web', target.properties.siteConfig));
  }
  if (name === 'slotconfignames' && method === 'PUT' && !slotted) {
    const p = body?.properties;
    const names = value => value === undefined || value === null || (Array.isArray(value) && value.every(item => typeof item === 'string'));
    if (!object(p) || !names(p.appSettingNames) || !names(p.connectionStringNames) || !names(p.azureStorageConfigNames)) {
      return badRequest('Slot configuration names must be arrays of strings.');
    }
    const properties = { appSettingNames: p.appSettingNames ?? null, connectionStringNames: p.connectionStringNames ?? null, azureStorageConfigNames: p.azureStorageConfigNames ?? null };
    store.putResource({ ...providerRoute, typePath: `sites/${parts[1]}/config/slotConfigNames`, body: { properties }, apiVersion,
      capability: capabilityForResourceType('Microsoft.Web/sites/config') });
    return ok(configResource(site, 'slotConfigNames', properties));
  }
  return null;
}

/**
 * ARM operations specific to web apps and deployment slots. Returns { status, body } when the route was handled,
 * or null to leave the request to the generic provider.
 */
export async function handleWebAppArm({ store, providerRoute, method, readBody, apiVersion, onResourcePut, onResourceDelete, appServiceRouter = null }) {
  const route = webAppTarget(store, providerRoute);
  if (!route || route.rest.length === 0) return null;
  const { parts, slotted, targetPath, rest, base, target, site, targetRoute } = route;
  if (!['restart', 'stop', 'start', 'slotsswap', 'config'].includes(rest[0])
    || (!slotted && !isWebAppKind(site?.kind) && !(rest[0] === 'config' && sharedSiteConfig.has(rest[1])))) return null;
  if (!slotted && ['restart', 'stop', 'start'].includes(rest[0])) return null;
  if (rest[0] === 'config' && rest.length === 2 && configWrites.has(rest[1]) && ['PUT', 'PATCH'].includes(method)) {
    return applyWebAppConfigWrite({ store, providerRoute, method, body: await readBody(), apiVersion, onResourcePut });
  }
  if (!target) return missing(providerRoute, targetPath);
  const sync = async (resource, resourceRoute = targetRoute) => {
    if (typeof onResourcePut === 'function') await onResourcePut({ store, providerRoute: resourceRoute, resourceType: resource.type, body: resource, apiVersion, resource: structuredClone(resource) });
  };

  if (['restart', 'stop', 'start'].includes(rest[0]) && rest.length === 1 && method === 'POST') {
    const running = target.properties?.state !== 'Stopped';
    if (rest[0] !== 'start' && running && typeof onResourceDelete === 'function') await onResourceDelete({ providerRoute: targetRoute, resourceType: target.type, resource: structuredClone(target) });
    target.properties = { ...target.properties, state: rest[0] === 'stop' ? 'Stopped' : 'Running' };
    store.touch(target);
    if (rest[0] === 'restart' || (rest[0] === 'start' && !running)) await sync(target);
    return { status: 200, body: undefined };
  }

  if (rest[0] === 'slotsswap' && rest.length === 1 && method === 'POST') {
    const body = await readBody();
    if (!object(body) || typeof body.targetSlot !== 'string' || !body.targetSlot) return badRequest("The parameter 'targetSlot' is required.");
    const destinationPath = lower(body.targetSlot) === 'production' ? `sites/${parts[1]}` : `sites/${parts[1]}/slots/${body.targetSlot}`;
    const destination = store.resources.get(`${base}/${destinationPath}`.toLowerCase());
    if (!destination) return appServiceError(404, 'NotFound', `Cannot find slot '${body.targetSlot}' for site '${parts[1]}'.`);
    if (destination === target) return badRequest('The source and target slots of a swap must be different.');
    const sticky = store.resources.get(`${site.id}/config/slotConfigNames`.toLowerCase())?.properties ?? {};
    const swapped = swapSiteConfigs(target.properties?.siteConfig ?? {}, destination.properties?.siteConfig ?? {}, sticky);
    appServiceRouter?.swapContent(target.id, destination.id);
    target.properties = { ...target.properties, siteConfig: swapped.source };
    destination.properties = { ...destination.properties, siteConfig: swapped.target };
    store.touch(target);
    store.touch(destination);
    await sync(target);
    await sync(destination, { ...providerRoute, typePath: destinationPath });
    return { status: 200, body: undefined };
  }

  if (rest[0] !== 'config') return null;
  const name = rest[1], list = rest[2] === 'list' && rest.length === 3;
  if (name === 'appsettings' && list && method === 'POST' && slotted) return ok(configResource(target, 'appsettings', settingsDictionary(target)));
  if (name === 'connectionstrings' && list && method === 'POST') return ok(configResource(target, 'connectionstrings', connectionDictionary(target)));
  if (name === 'web' && rest.length === 2 && method === 'GET' && slotted) return ok(configResource(target, 'web', target.properties?.siteConfig ?? {}));
  if (name === 'publishingcredentials' && list && method === 'POST') {
    const credentials = appServicePublishingCredentials(target), scmHost = webAppHostNames(target)?.scmHost;
    return ok(configResource(target, 'publishingcredentials', { name: credentials.publishingUserName, ...credentials,
      scmUri: `https://${encodeURIComponent(credentials.publishingUserName)}:${credentials.publishingPassword}@${scmHost}` }));
  }
  if (name === 'slotconfignames' && rest.length === 2 && !slotted && method === 'GET') {
    return ok(configResource(site, 'slotConfigNames', store.resources.get(`${site.id}/config/slotConfigNames`.toLowerCase())?.properties
      ?? { appSettingNames: null, connectionStringNames: null, azureStorageConfigNames: null }));
  }
  return null;
}
