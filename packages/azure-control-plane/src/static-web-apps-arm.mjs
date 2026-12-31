import { randomBytes } from 'node:crypto';
import { capabilityById } from '../../core/src/azure-tier1-capabilities.mjs';
import {
  canonicalSkuName, deploymentToken, forgetStaticSite, generateDefaultHostname, issueDeploymentToken, locationSlug,
  parseRoles, planLimits, productionEnvironment, staticSiteUserId, staticSiteUsers,
} from '../../core/src/static-web-apps.mjs';
import { validateDocumentedValues } from './documented-values.mjs';
import { validateNameAndLocation } from './provider-validation.mjs';
import { providerRouteFromResourceId, readBody, sendError, sendJson } from './server-support.mjs';

// Type words arrive in their listed spelling. Actions and the one fixed settings name are not types, so they are respelled here.
const fixedSegments = new Map(['appsettings', 'listSecrets', 'resetapikey', 'listAppSettings', 'createUserInvitation', 'listUsers', 'validate']
  .map(name => [name.toLowerCase(), name]));
const backendKinds = { linkedbackends: 'backendResourceId', userprovidedfunctionapps: 'functionAppResourceId' };
const backendTypes = ['linkedBackends', 'userProvidedFunctionApps'];
const providers = new Set(['aad', 'github', 'twitter']);

const error = (status, code, message) => ({ status, body: { error: { code, message, details: [] } } });
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const unreadableBody = () => error(400, 'InvalidRequestContent', 'The request content was invalid and could not be deserialized.');
const nowIso = () => new Date().toISOString();

export function isStaticSiteType(resourceType) {
  return /^Microsoft\.Web\/staticSites(\/|$)/i.test(resourceType);
}

function canonical(providerRoute) {
  const parts = providerRoute.typePath.split('/');
  return { ...providerRoute,
    typePath: parts.map((part, index) => index % 2 === 0 || part.toLowerCase() === 'appsettings'
      ? fixedSegments.get(part.toLowerCase()) ?? part : part).join('/') };
}

const siteRouteOf = route => ({ ...route, typePath: route.typePath.split('/').slice(0, 2).join('/') });
const childRoute = (route, length) => ({ ...route, typePath: route.typePath.split('/').slice(0, length).join('/') });
const notFound = route => error(404, 'ResourceNotFound',
  `The Resource 'Microsoft.Web/${route.typePath}' under resource group '${route.resourceGroupName}' was not found.`);

function stored(store, route) {
  return store.resources.get(store.getResource(route)?.id.toLowerCase());
}

// The site record lists its custom domains and backends, as Azure does.
function refreshSite(store, siteRoute) {
  const site = stored(store, siteRoute);
  if (!site) return;
  const list = typePath => store.listResourcesByType({ ...siteRoute, typePath: `${siteRoute.typePath}/${typePath}` });
  const customDomains = list('customDomains').map(domain => domain.properties.domainName);
  const linkedBackends = list('linkedBackends').map(item => ({ backendResourceId: item.properties.backendResourceId,
    region: item.properties.region, createdOn: item.properties.createdOn, provisioningState: item.properties.provisioningState }));
  const userProvidedFunctionApps = list('userProvidedFunctionApps').map(item => ({ id: item.id, name: item.name.split('/').at(-1),
    type: item.type, properties: item.properties }));
  store.unrefused(() => store.change(site, { properties: { ...site.properties, customDomains, linkedBackends, userProvidedFunctionApps } }));
}

function put(store, route, body, onResourcePut, apiVersion) {
  const capability = capabilityById('static-web-apps');
  const resourceType = `Microsoft.Web/${route.typePath.split('/').filter((_, index) => index % 2 === 0).join('/')}`;
  const result = store.putResource({ ...route, body, apiVersion, capability });
  onResourcePut?.({ store, providerRoute: route, resourceType, body, apiVersion, capability, resource: result.resource });
  return result;
}

function validateSiteBody(body, existing) {
  const sku = body.sku?.name ?? existing?.sku?.name;
  if (!sku) return error(400, 'InvalidRequestContent', 'The sku property is required.');
  if (!existing && !body.location) return error(400, 'LocationRequired', 'The location property is required for this definition.');
  return (body.location ? validateNameAndLocation('Microsoft.Web/staticSites', body.location, null, existing) : null) ?? validateDocumentedValues('Microsoft.Web/staticSites', body, existing);
}

function putSite(store, route, body, onResourcePut, apiVersion, merge = false) {
  const existing = store.getResource(route);
  if (merge && !existing) return notFound(route);
  const invalid = validateSiteBody(body, existing);
  if (invalid) return invalid;
  const skuName = canonicalSkuName(body.sku?.name ?? existing?.sku?.name);
  const location = body.location ?? existing?.location;
  const supplied = body.properties ?? {};
  const properties = {
    ...(merge ? existing.properties : {}),
    ...supplied,
    defaultHostname: existing?.properties?.defaultHostname ?? generateDefaultHostname(),
    contentDistributionEndpoint: `https://content-${locationSlug(location)}.infrastructure.azurestaticapps.net`,
    keyVaultReferenceIdentity: supplied.keyVaultReferenceIdentity ?? existing?.properties?.keyVaultReferenceIdentity ?? 'SystemAssigned',
    stagingEnvironmentPolicy: supplied.stagingEnvironmentPolicy ?? existing?.properties?.stagingEnvironmentPolicy ?? 'Enabled',
    allowConfigFileUpdates: supplied.allowConfigFileUpdates ?? existing?.properties?.allowConfigFileUpdates ?? true,
    provider: supplied.provider ?? existing?.properties?.provider ?? (supplied.repositoryUrl ? 'GitHub' : 'None'),
    enterpriseGradeCdnStatus: 'Disabled',
    publicNetworkAccess: supplied.publicNetworkAccess ?? existing?.properties?.publicNetworkAccess ?? null,
    privateEndpointConnections: [],
    databaseConnections: [],
    customDomains: existing?.properties?.customDomains ?? [],
    linkedBackends: existing?.properties?.linkedBackends ?? [],
    userProvidedFunctionApps: existing?.properties?.userProvidedFunctionApps ?? [],
    provisioningState: 'Succeeded',
  };
  delete properties.repositoryToken;
  const linked = existing && backendTypes.map(type => `${route.typePath}/${type}`)
    .some(typePath => store.listResourcesByType({ ...route, typePath }).length);
  if (linked && !planLimits({ sku: { name: skuName } }).linkedBackends) {
    return error(400, 'BadRequest', 'Linked backends require the Standard plan. Remove the linked backend before moving to the Free plan.');
  }
  const result = put(store, route, {
    location, tags: body.tags ?? existing?.tags ?? {}, identity: body.identity ?? existing?.identity,
    sku: { name: skuName, tier: skuName }, kind: body.kind ?? existing?.kind, properties,
  }, onResourcePut, apiVersion);
  if (!existing) {
    forgetStaticSite(store, result.resource.id);
    issueDeploymentToken(store, result.resource.id);
  }
  return { status: 200, body: store.getResource(route) };
}

function putAppSettings(store, route, body, onResourcePut, apiVersion) {
  const parent = childRoute(route, route.typePath.split('/').length - 2);
  if (!store.getResource(parent)) return notFound(parent);
  const settings = body.properties ?? {};
  if (typeof settings !== 'object' || Array.isArray(settings) || Object.values(settings).some(value => typeof value !== 'string')) {
    return error(400, 'BadRequest', 'Application settings must be a dictionary of string values.');
  }
  const result = store.atomic(() => {
    store.deleteResource(route);
    return put(store, route, { properties: settings, kind: body.kind }, onResourcePut, apiVersion);
  });
  store.change(stored(store, route), { properties: { ...settings } });
  return { status: 200, body: { id: result.resource.id, name: 'appsettings', type: 'Microsoft.Web/staticSites/config', properties: settings } };
}

function listAppSettings(store, ownerRoute) {
  if (!store.getResource(ownerRoute)) return notFound(ownerRoute);
  const configRoute = { ...ownerRoute, typePath: `${ownerRoute.typePath}/config/appsettings` };
  const settings = store.getResource(configRoute);
  return { status: 200, body: { id: settings?.id ?? store.getResource(ownerRoute).id + '/config/appsettings', name: 'appsettings',
    type: 'Microsoft.Web/staticSites/config', properties: settings?.properties ?? {} } };
}

function putCustomDomain(store, route, body, onResourcePut, apiVersion) {
  const siteRoute = siteRouteOf(route);
  const site = store.getResource(siteRoute);
  if (!site) return notFound(siteRoute);
  const domainName = route.typePath.split('/').at(-1).toLowerCase();
  if (!/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(domainName) || domainName.endsWith('.azurestaticapps.net')) {
    return error(400, 'BadRequest', `The custom domain '${domainName}' is not a valid host name.`);
  }
  const existing = store.getResource(route);
  const domains = store.listResourcesByType({ ...siteRoute, typePath: `${siteRoute.typePath}/customDomains` });
  if (!existing && domains.length >= planLimits(site).customDomains) {
    return error(400, 'BadRequest', `The ${site.sku.name} plan allows at most ${planLimits(site).customDomains} custom domains.`);
  }
  const validationMethod = body.properties?.validationMethod ?? existing?.properties?.validationMethod ?? 'cname-delegation';
  if (!['cname-delegation', 'dns-txt-token'].includes(validationMethod)) {
    return error(400, 'BadRequest', `The validation method '${validationMethod}' is not supported.`);
  }
  put(store, route, { properties: {
    domainName, validationMethod, createdOn: existing?.properties?.createdOn ?? nowIso(), status: 'Ready', errorMessage: null,
    ...(validationMethod === 'dns-txt-token' ? { validationToken: existing?.properties?.validationToken ?? randomBytes(16).toString('hex') } : {}),
  } }, onResourcePut, apiVersion);
  refreshSite(store, siteRoute);
  return { status: 200, body: store.getResource(route) };
}

function putBackend(store, route, body, onResourcePut, apiVersion) {
  const parts = route.typePath.split('/');
  const kind = parts.at(-2).toLowerCase();
  const field = backendKinds[kind];
  const siteRoute = siteRouteOf(route);
  const site = store.getResource(siteRoute);
  if (!site) return notFound(siteRoute);
  const ownerRoute = childRoute(route, parts.length - 2);
  if (!store.getResource(ownerRoute)) return notFound(ownerRoute);
  if (!planLimits(site).linkedBackends) return error(400, 'BadRequest', 'Linked backends require the Standard plan.');
  const backendId = body.properties?.[field];
  const backendRoute = providerRouteFromResourceId(backendId);
  if (!backendRoute) return error(400, 'BadRequest', `The property '${field}' must be a fully qualified resource ID.`);
  if (!store.getResource(backendRoute)) return error(400, 'BadRequest', `The backend resource '${backendId}' was not found.`);
  const owned = backendTypes.flatMap(type => store.listResourcesByType({ ...ownerRoute, typePath: `${ownerRoute.typePath}/${type}` }));
  const selfId = `${store.getResource(ownerRoute).id}/${parts.at(-2)}/${parts.at(-1)}`.toLowerCase();
  if (owned.some(item => item.id.toLowerCase() !== selfId)) {
    return error(409, 'Conflict', 'An environment can be linked to only one backend. Unlink the existing backend first.');
  }
  const existing = store.getResource(route);
  const properties = kind === 'linkedbackends'
    ? { backendResourceId: backendId, region: body.properties?.region ?? site.location, createdOn: existing?.properties?.createdOn ?? nowIso(), provisioningState: 'Succeeded' }
    : { functionAppResourceId: backendId, functionAppRegion: body.properties?.functionAppRegion ?? site.location, createdOn: existing?.properties?.createdOn ?? nowIso() };
  put(store, route, { properties }, onResourcePut, apiVersion);
  refreshBackends(store, ownerRoute);
  return { status: 200, body: store.getResource(route) };
}

function refreshBackends(store, ownerRoute) {
  if (ownerRoute.typePath.split('/').length === 2) return refreshSite(store, ownerRoute);
  const build = stored(store, ownerRoute);
  if (!build) return;
  const list = typePath => store.listResourcesByType({ ...ownerRoute, typePath: `${ownerRoute.typePath}/${typePath}` });
  const linkedBackends = list('linkedBackends').map(item => ({ backendResourceId: item.properties.backendResourceId,
    region: item.properties.region, createdOn: item.properties.createdOn, provisioningState: item.properties.provisioningState }));
  const userProvidedFunctionApps = list('userProvidedFunctionApps').map(item => ({ id: item.id, name: item.name.split('/').at(-1),
    type: item.type, properties: item.properties }));
  store.unrefused(() => store.change(build, { properties: { ...build.properties, linkedBackends, userProvidedFunctionApps } }));
}

// PUT for every writable static site type; ARM requests and template deployments both use it.
export function putStaticSiteResource({ store, providerRoute, body = {}, apiVersion, onResourcePut = null, merge = false }) {
  if (!plain(body)) return unreadableBody();
  const route = canonical(providerRoute);
  const lower = route.typePath.toLowerCase().split('/');
  const shape = lower.filter((_, index) => index % 2 === 0).join('/');
  if (shape === 'staticsites' && lower.length === 2) return putSite(store, route, body, onResourcePut, apiVersion, merge);
  if (shape === 'staticsites/config' && lower[3] === 'appsettings') return putAppSettings(store, route, body, onResourcePut, apiVersion);
  if (shape === 'staticsites/builds/config' && lower[5] === 'appsettings') return putAppSettings(store, route, body, onResourcePut, apiVersion);
  if (shape === 'staticsites/customdomains' && lower.length === 4) return putCustomDomain(store, route, body, onResourcePut, apiVersion);
  if (/^staticsites(\/builds)?\/(linkedbackends|userprovidedfunctionapps)$/.test(shape) && lower.length % 2 === 0) {
    return putBackend(store, route, body, onResourcePut, apiVersion);
  }
  if (shape === 'staticsites/builds' && lower.length === 4) {
    return error(405, 'MethodNotAllowed', 'Static site environments are created by content deployments, not by PUT.');
  }
  return error(501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate PUT on Microsoft.Web/${route.typePath}.`);
}

function userBody(site, user) {
  return { id: `${site.id}/authproviders/${user.provider}/users/${user.userId}`, name: user.userId,
    type: 'Microsoft.Web/staticSites/authproviders/users',
    properties: { provider: user.provider, userId: user.userId, displayName: user.userDetails,
      roles: ['anonymous', 'authenticated', ...user.roles].join(',') } };
}

function createInvitation(store, site, body) {
  if (!plain(body)) return unreadableBody();
  if (body.properties != null && !plain(body.properties)) return unreadableBody();
  const properties = body.properties ?? {};
  const provider = String(properties.provider ?? '').toLowerCase();
  const domain = String(properties.domain ?? '').toLowerCase();
  const roles = parseRoles(properties.roles).filter(role => !['anonymous', 'authenticated'].includes(role.toLowerCase()));
  const hours = Number(properties.numHoursToExpiration ?? 24);
  if (!providers.has(provider)) return error(400, 'BadRequest', `The authentication provider '${properties.provider}' does not support invitations.`);
  if (!properties.userDetails) return error(400, 'BadRequest', 'The userDetails property is required.');
  if (!roles.length) return error(400, 'BadRequest', 'At least one custom role is required.');
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) return error(400, 'BadRequest', 'numHoursToExpiration must be between 1 and 168.');
  if (domain !== site.properties.defaultHostname && !site.properties.customDomains.includes(domain)) {
    return error(400, 'BadRequest', `The domain '${properties.domain}' is not a host name of this static site.`);
  }
  const users = staticSiteUsers(store, site.id);
  const userId = staticSiteUserId(site.id, provider, properties.userDetails);
  users.set(`${provider}/${String(properties.userDetails).toLowerCase()}`, { provider, userDetails: properties.userDetails, userId, roles });
  const invitation = randomBytes(16).toString('hex');
  return { status: 200, body: { id: `${site.id}/invitations/${invitation}`, name: invitation, type: 'Microsoft.Web/staticSites/invitations',
    properties: { invitationUrl: `https://${domain}/.auth/login/${provider}?invitation=${invitation}`,
      expiresOn: new Date(Date.now() + hours * 3600 * 1000).toISOString() } } };
}

function deleteStaticSiteResource(store, route, onResourceDelete) {
  const lower = route.typePath.toLowerCase().split('/');
  const shape = lower.filter((_, index) => index % 2 === 0).join('/');
  if (shape === 'staticsites/builds' && lower[3] === productionEnvironment) {
    return error(400, 'BadRequest', 'The production environment cannot be deleted. Delete the static site instead.');
  }
  if (!['staticsites', 'staticsites/builds', 'staticsites/customdomains', 'staticsites/linkedbackends', 'staticsites/userprovidedfunctionapps',
    'staticsites/builds/linkedbackends', 'staticsites/builds/userprovidedfunctionapps'].includes(shape) || lower.length % 2 !== 0) {
    return error(501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate DELETE on Microsoft.Web/${route.typePath}.`);
  }
  const resource = store.getResource(route);
  if (!resource) return { status: 204 };
  store.deleteResource(route);
  if (shape === 'staticsites') forgetStaticSite(store, resource.id);
  onResourceDelete?.({ store, providerRoute: route, resourceType: resource.type, resource });
  if (shape.endsWith('backends') || shape.endsWith('functionapps')) refreshBackends(store, childRoute(route, lower.length - 2));
  if (shape === 'staticsites/customdomains') refreshSite(store, siteRouteOf(route));
  return { status: 200 };
}

// Handles every Microsoft.Web/staticSites ARM route. Returns false only for routes it does not own.
export async function handleStaticSiteRequest({ req, res, store, providerRoute, method, apiVersion, onResourcePut, onResourceDelete }) {
  const route = canonical(providerRoute);
  const parts = route.typePath.split('/');
  const lower = parts.map(part => part.toLowerCase());
  if (lower[0] !== 'staticsites') return false;
  const respond = result => sendJson(res, result.status, result.body);
  if (!store.getResourceGroup(route.subscriptionId, route.resourceGroupName)) {
    return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${route.resourceGroupName}' could not be found.`);
  }
  const siteRoute = siteRouteOf(route);
  const site = parts.length >= 2 ? store.getResource(siteRoute) : null;
  const collections = new Set(['builds', 'customdomains', 'linkedbackends', 'userprovidedfunctionapps']);

  if (parts.length === 1) {
    if (method !== 'GET') return sendError(res, 405, 'MethodNotAllowed', 'The static sites collection supports GET.');
    return sendJson(res, 200, { value: store.listResourcesByType(route), nextLink: null });
  }
  if (parts.length === 2) {
    if (method === 'GET') return site ? sendJson(res, 200, site) : respond(notFound(route));
    if (method === 'PUT') return respond(putStaticSiteResource({ store, providerRoute: route, body: await readBody(req), apiVersion, onResourcePut }));
    if (method === 'PATCH') return respond(putStaticSiteResource({ store, providerRoute: route, body: await readBody(req), apiVersion, onResourcePut, merge: true }));
    if (method === 'DELETE') return respond(deleteStaticSiteResource(store, route, onResourceDelete));
    return sendError(res, 405, 'MethodNotAllowed', `The static site does not support ${method}.`);
  }
  if (!site) return respond(notFound(siteRoute));

  const action = lower.at(-1);
  const isCollection = parts.length % 2 === 1;
  if (isCollection && method === 'POST') {
    if (parts.length === 3 && action === 'listsecrets') return sendJson(res, 200, { properties: { apiKey: deploymentToken(store, site.id) } });
    if (parts.length === 3 && action === 'resetapikey') { issueDeploymentToken(store, site.id); return sendJson(res, 200); }
    if (parts.length === 3 && action === 'listappsettings') return respond(listAppSettings(store, siteRoute));
    if (parts.length === 5 && lower[2] === 'builds' && action === 'listappsettings') return respond(listAppSettings(store, childRoute(route, 4)));
    if (parts.length === 3 && action === 'createuserinvitation') return respond(createInvitation(store, site, await readBody(req)));
    if (parts.length === 5 && lower[2] === 'authproviders' && action === 'listusers') {
      const provider = lower[3];
      const value = [...staticSiteUsers(store, site.id).values()].filter(user => provider === 'all' || user.provider === provider).map(user => userBody(site, user));
      return sendJson(res, 200, { value, nextLink: null });
    }
    if (parts.length === 5 && lower[2] === 'customdomains' && action === 'validate') {
      return store.getResource(childRoute(route, 4)) ? sendJson(res, 200) : respond(notFound(childRoute(route, 4)));
    }
  }
  if (isCollection && method === 'GET' && (parts.length === 3 && collections.has(action)
    || parts.length === 5 && lower[2] === 'builds' && Object.hasOwn(backendKinds, action))) {
    const owner = childRoute(route, parts.length - 1);
    if (!store.getResource(owner)) return respond(notFound(owner));
    return sendJson(res, 200, { value: store.listResourcesByType(route), nextLink: null });
  }
  if (parts.length === 6 && lower[2] === 'authproviders' && lower[4] === 'users') {
    const users = staticSiteUsers(store, site.id);
    const entry = [...users.entries()].find(([, user]) => user.userId === lower[5] && (lower[3] === 'all' || user.provider === lower[3]));
    if (!entry) return sendError(res, 404, 'NotFound', `The user '${parts[5]}' was not found.`);
    if (method === 'DELETE') { users.delete(entry[0]); return sendJson(res, 200); }
    if (method === 'PATCH') {
      const body = await readBody(req);
      if (!plain(body) || (body.properties != null && !plain(body.properties))) return respond(unreadableBody());
      entry[1].roles = parseRoles(body.properties?.roles).filter(role => !['anonymous', 'authenticated'].includes(role.toLowerCase()));
      return sendJson(res, 200, userBody(site, entry[1]));
    }
    return sendError(res, 405, 'MethodNotAllowed', `Static site users do not support ${method}.`);
  }
  if (!isCollection) {
    if (method === 'PUT') return respond(putStaticSiteResource({ store, providerRoute: route, body: await readBody(req), apiVersion, onResourcePut }));
    if (method === 'DELETE') return respond(deleteStaticSiteResource(store, route, onResourceDelete));
    if (method === 'GET' && !lower.includes('config')) {
      const resource = store.getResource(route);
      return resource ? sendJson(res, 200, resource) : respond(notFound(route));
    }
  }
  return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate ${method} on Microsoft.Web/${route.typePath}.`, [
    { code: 'ExplicitGap', message: 'Unsupported Static Web Apps routes fail closed until captured and implemented.' },
  ]);
}
