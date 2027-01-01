import { isDeepStrictEqual } from 'node:util';
import { appServicePublishingCredentials, connectionStringTypes, isWebAppKind, swapSiteConfigs, webAppHostNames } from '../../core/src/app-service-sites.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { refusedMountPolicy, withStoredWriteOnly, withoutMountKeys } from './arm-response.mjs';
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
  for (const key of ['appSettings', 'connectionStrings', 'azureStorageAccounts']) {
    if (config[key] != null) continue;
    // A list that an earlier version stored malformed is not carried over, as before.
    if (stored?.[key] != null && (webApp === undefined || !validateSiteSettings({ [key]: stored[key] }, webApp))) config[key] = stored[key]; else delete config[key];
  }
}

export function validateSiteSettings(config, webApp = false) {
  if (!object(config)) return badRequest('The parameter SiteConfig has an invalid value.');
  for (const key of ['appSettings', 'connectionStrings']) {
    // A policy that removes an entry leaves a hole, which every skips.
    if (config[key] != null && !(Array.isArray(config[key]) && [...config[key]].every(object))) {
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

const settingLists = ['appSettings', 'connectionStrings'];

// What a config/web write stores: fields that are left out stay and null clears one, except for the lists, where a GET shows null.
function webConfig(target, sent, preview = false) {
  const stored = target?.properties?.siteConfig;
  const properties = { ...stored, ...sent, appSettings: sent.appSettings, connectionStrings: sent.connectionStrings };
  for (const name in sent) if (sent[name] === null) delete properties[name];
  preserveSiteSettings(properties, stored, isWebAppKind(target?.kind));
  if (preview && sent.azureStorageAccounts == null && properties.azureStorageAccounts != null) {
    properties.azureStorageAccounts = withoutMountKeys(properties.azureStorageAccounts);
  }
  if (!preview && target && sent.azureStorageAccounts != null) {
    const mounts = keptMounts(target, sent.azureStorageAccounts);
    if (mounts.refused) return mounts;
    properties.azureStorageAccounts = mounts.value;
  }
  return { stored, properties };
}

// The mounts as a write stores them, with the access keys that it may keep.
function keptMounts(target, azureStorageAccounts) {
  const result = withStoredWriteOnly(target.type, { properties: { siteConfig: { azureStorageAccounts } } }, target);
  return result.refused ? result : { value: result.body.properties.siteConfig.azureStorageAccounts };
}

const webConfigWrite = ({ base, parts }, { stored, properties }) => ({ id: `${base}/${parts.join('/')}`, name: parts.filter((_, index) => index % 2 === 1).join('/'), type: 'Microsoft.Web/sites/config', body: { properties }, kept: { stored } });

/** A write as policy has to see it: with the stored site, config/web or Redis settings that it keeps, which `kept` names. */
export function withKeptSettings(store, providerRoute, write) {
  const { properties: sent = {} } = write.body ?? {}, type = lower(write.type);
  if (!object(write.body) || !object(sent)) return write;
  if (/^microsoft\.web\/sites(\/slots)?\/config$/.test(type) && /\/web$/i.test(write.id)) {
    const route = webAppTarget(store, providerRoute);
    return { ...write, ...webConfigWrite(route, webConfig(route.target, sent, true)), unknownMountKeys: sent.azureStorageAccounts == null ? 'inherited' : 'omitted' };
  }
  const key = { 'microsoft.web/sites': 'siteConfig', 'microsoft.web/sites/slots': 'siteConfig', 'microsoft.cache/redis': 'redisConfiguration' }[type];
  const target = store.resources.get(write.id.toLowerCase());
  const stored = target?.properties?.[key], omitted = sent[key] == null, value = sent[key] ?? stored;
  if (!key || !object(value)) return write;
  const config = { ...value };
  if (key === 'siteConfig') preserveSiteSettings(config, stored);
  const { kind } = write.body, app = store.resources.get(write.id.toLowerCase().replace(/\/slots\/[^/]+$/, ''));
  return { ...write, body: { ...write.body, properties: { ...sent, [key]: config } }, kept: { key, stored, omitted, webApp: isWebAppKind(typeof kind === 'string' ? kind : app?.kind) } };
}

const redisSecret = /storage-connection-string/i, listName = /^(appSettings|connectionStrings)$/i;
const isSecret = ([field, value]) => /^(value|connectionString)$/i.test(field) && value != null;

/** The settings that policy output may show: a secret that the write keeps is hidden. */
export function withoutKeptSecrets(properties, { key, stored }) {
  const redis = key === 'redisConfiguration', named = redis ? redisSecret : listName;
  const kept = new Set(Object.entries(stored ?? {}).flatMap(([name, value]) => !named.test(name) ? [] : redis ? [value]
    : [value].flat().filter(object).flatMap(item => Object.entries(item).filter(isSecret).map(([, secret]) => secret))).map(value => JSON.stringify(value)));
  const cover = value => kept.has(JSON.stringify(value)) ? '********' : value;
  const hide = config => Object.fromEntries(Object.entries(config).map(([name, value]) => {
    if (value == null || !named.test(name)) return [name, value];
    if (redis) return [name, cover(value)];
    // Only a kept list can be malformed here.
    if (!Array.isArray(value) || !value.every(object)) return [name, '********'];
    return [name, value.map(item => Object.fromEntries(Object.entries(item).map(entry => isSecret(entry) ? [entry[0], cover(entry[1])] : entry)))];
  }));
  return !key ? hide(properties) : object(properties[key]) ? { ...properties, [key]: hide(properties[key]) } : properties;
}

const removesKept = () => envelopedError(501, 'GlobalStackPolicyEffectNotSupported', 'A policy removes stored settings that this write keeps, which is not supported locally.');
const withoutSettings = properties => properties === undefined ? removesKept() : object(properties) ? null : badRequest('The parameter SiteConfig has an invalid value.');

/** Takes out again what withKeptSettings added, unless a policy changed it. Returns { body } or { error }. */
export function withoutKeptSettings(body, sent, { body: { properties: seen }, kept: { key, stored, omitted, webApp } }) {
  const properties = { ...body.properties }, now = properties[key], view = seen[key];
  if (omitted && now == null) return { error: removesKept() };
  if (omitted && (!object(now) || key === 'redisConfiguration' && Object.entries(now).some(([name, value]) => redisSecret.test(name)
    && value != null && typeof value !== 'string' && !isDeepStrictEqual(value, stored[name])))) return { error: badRequest(`The parameter ${key} has an invalid value.`) };
  if (omitted && isDeepStrictEqual(now, view)) delete properties[key];
  else if (key === 'siteConfig' && object(now)) {
    const config = properties[key] = { ...now };
    for (const name of settingLists) {
      if (view[name] == null) continue;
      // A list that a policy took out is cleared, not kept.
      if (now[name] == null) config[name] = [];
      else if (sent.properties?.[key]?.[name] == null && isDeepStrictEqual(now[name], view[name])) delete config[name];
    }
    if (omitted) preserveSiteSettings(config, stored, webApp);
    const error = omitted && validateSiteSettings(config, webApp);
    if (error) return { error };
  }
  return { body: { ...body, properties } };
}

export function validateAppSettings(properties) {
  const valid = object(properties) && Object.values(properties).every(value => typeof value === 'string');
  return valid ? null : badRequest('Application settings must be a dictionary of string values.');
}

const configWrites = new Set(['appsettings', 'connectionstrings', 'web', 'slotconfignames', 'azurestorageaccounts']);
// Config documents shared by web apps and Function Apps.
const sharedSiteConfig = new Set([...configWrites, 'publishingcredentials']);
const missing = (providerRoute, targetPath) => ({ status: 404, body: { error: { code: 'ResourceNotFound',
  message: `The Resource 'Microsoft.Web/${targetPath}' under resource group '${providerRoute.resourceGroupName}' was not found.` } } });

/**
 * Applies a config write (appsettings, connectionstrings, web, slotConfigNames, azurestorageaccounts) to a web app or slot record and resyncs it.
 * Used by direct ARM calls and by template deployments of Microsoft.Web/sites/config. Returns null for other routes.
 */
export function applyWebAppConfigWrite({ store, providerRoute, method, body, apiVersion, onResourcePut, evaluate = () => ({}) }) {
  const route = webAppTarget(store, providerRoute);
  if (!route || route.rest.length !== 2 || route.rest[0] !== 'config' || !configWrites.has(route.rest[1]) || !['PUT', 'PATCH'].includes(method)) return null;
  const { target, site, slotted, rest, parts, targetRoute } = route;
  if (!target) return missing(providerRoute, route.targetPath);
  const name = rest[1], config = target.properties?.siteConfig ?? {};
  // The names of a Function App may differ only in case.
  const update = (siteConfig, sent = isWebAppKind(target.kind) ? siteConfig : {}) => {
    const error = validateSiteConfig(sent);
    if (error) return error;
    store.change(target, { properties: { ...target.properties, siteConfig } });
    if (typeof onResourcePut === 'function') onResourcePut({ store, providerRoute: targetRoute, resourceType: target.type, body: target, apiVersion, resource: structuredClone(target) });
    return null;
  };
  // What policy makes of the sent properties, which are checked before and after.
  const decide = validate => {
    const invalid = validate(body?.properties);
    if (invalid) return { error: invalid };
    const gate = evaluate({ ...webConfigWrite(route, { properties: body.properties }), type: `${target.type}/config` });
    if (gate.error) return gate;
    const properties = gate.changed ? gate.view.properties : body.properties;
    return { properties, error: validate(properties) };
  };
  if (name === 'appsettings' && method === 'PUT') {
    const { properties, error } = decide(validateAppSettings);
    return error
      ?? update({ ...config, appSettings: Object.entries(properties).map(([key, value]) => ({ name: key, value })) })
      ?? ok(configResource(target, 'appsettings', settingsDictionary(target)));
  }
  if (name === 'connectionstrings' && method === 'PUT') {
    const { properties, error } = decide(sent => object(sent) && Object.values(sent).every(value => object(value) && typeof value.value === 'string')
      ? null : badRequest('Connection strings must map names to { value, type }.'));
    return error ?? update({ ...config, connectionStrings: Object.entries(properties)
      .map(([key, value]) => ({ name: key, connectionString: value.value, type: value.type ?? 'Custom' })) })
      ?? ok(configResource(target, 'connectionstrings', connectionDictionary(target)));
  }
  if (name === 'azurestorageaccounts' && method === 'PUT') {
    const sent = body?.properties;
    if (!object(sent)) return badRequest("Missing 'properties'");
    let mounts = keptMounts(target, sent);
    if (mounts.refused) return mounts;
    const { properties, error } = decide(value => object(value) ? null : badRequest("Missing 'properties'"));
    if (error) return error;
    if (properties !== sent) mounts = keptMounts(target, properties);
    if (mounts.refused) return mounts;
    return update({ ...config, azureStorageAccounts: mounts.value }, {})
      ?? ok(configResource(target, 'azurestorageaccounts', Object.fromEntries(Object.entries(properties).map(([mount, settings]) =>
        [mount, object(settings) ? Object.fromEntries(Object.entries(settings).filter(([key]) => lower(key) !== 'accesskey')) : settings]))));
  }
  if (name === 'web') {
    if (!object(body?.properties)) return badRequest('The parameter SiteConfig has an invalid value.');
    const prepared = webConfig(target, body.properties);
    if (prepared.refused) return prepared;
    const { properties: next } = prepared;
    // Only the lists that were sent, or that a policy set, are checked here.
    const validate = isWebAppKind(target.kind) ? validateSiteConfig : validateSiteSettings;
    const checked = (now, sent) => validate({ ...now, ...Object.fromEntries(settingLists.map(key => [key, sent(key) ? now[key] : undefined])) });
    const error = checked(next, key => body.properties[key] != null);
    if (error) return error;
    const gate = evaluate(webConfigWrite(route, { stored: config, properties: next }));
    if (gate.error) return gate.error;
    const properties = gate.changed ? gate.view.properties : next;
    const invalid = withoutSettings(properties) || gate.changed && checked(properties, key => !isDeepStrictEqual(properties[key], next[key]));
    if (!invalid && gate.changed) {
      const refused = refusedMountPolicy(body.properties.azureStorageAccounts, next.azureStorageAccounts, properties.azureStorageAccounts);
      if (refused) return { refused };
    }
    return invalid || (update(properties, {}) ?? ok(configResource(target, 'web', target.properties.siteConfig)));
  }
  if (name === 'slotconfignames' && method === 'PUT' && !slotted) {
    const names = value => value === undefined || value === null || (Array.isArray(value) && value.every(item => typeof item === 'string'));
    const { properties: p, error } = decide(sent => object(sent) && names(sent.appSettingNames) && names(sent.connectionStringNames) && names(sent.azureStorageConfigNames)
      ? null : badRequest('Slot configuration names must be arrays of strings.'));
    if (error) return error;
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
export async function handleWebAppArm({ store, providerRoute, method, readBody, apiVersion, onResourcePut, onResourceDelete, appServiceRouter = null, evaluate }) {
  const route = webAppTarget(store, providerRoute);
  if (!route || route.rest.length === 0) return null;
  const { parts, slotted, targetPath, rest, base, target, site, targetRoute } = route;
  if (!['restart', 'stop', 'start', 'slotsswap', 'config'].includes(rest[0])
    || (!slotted && !isWebAppKind(site?.kind) && !(rest[0] === 'config' && sharedSiteConfig.has(rest[1])))) return null;
  if (!slotted && ['restart', 'stop', 'start'].includes(rest[0])) return null;
  if (rest[0] === 'config' && rest.length === 2 && configWrites.has(rest[1]) && ['PUT', 'PATCH'].includes(method)) {
    return applyWebAppConfigWrite({ store, providerRoute, method, body: await readBody(), apiVersion, onResourcePut, evaluate });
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
    if ([target, destination].some(item => appServiceRouter?.deploying(item.id))) {
      return appServiceError(409, 'Conflict', 'Cannot swap the slots while a deployment to one of them is in progress.');
    }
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
