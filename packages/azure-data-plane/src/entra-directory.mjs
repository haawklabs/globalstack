import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual, X509Certificate } from 'node:crypto';
import { withoutTrailing } from '../../core/src/trim-run.mjs';

export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const lower = value => String(value ?? '').toLowerCase();
export const graphAppId = '00000003-0000-0000-c000-000000000000';
export const graphResource = 'https://graph.microsoft.com';
export const tokenExchangeAudience = 'api://AzureADTokenExchange';

// Public permission identifiers of Microsoft Graph, as its service principal publishes them.
const graphAppRoles = {
  'Application.Read.All': '9a5d68dd-52b0-4cc2-bd40-abcf44ac3a30',
  'Application.ReadWrite.All': '1bfefb4e-e0b5-418b-a88f-73c46d2cc8e9',
  'AppRoleAssignment.ReadWrite.All': '06b708a9-e830-4db3-a914-8e69da51d44f',
  'Directory.Read.All': '7ab1d382-f21e-4acd-a863-ba3e13f7da61',
  'Directory.ReadWrite.All': '19dbc75e-c2e2-444c-a770-ec69d8559fc7',
  'Group.Create': 'bf7b1a76-6e77-406b-b258-bf5c7720e98f',
  'Group.Read.All': '5b567255-7703-4780-807c-7be8301ae99b',
  'Group.ReadWrite.All': '62a82d76-70ea-41e2-9197-370581804d09',
  'GroupMember.Read.All': '98830695-27a2-44f7-8c18-0c3ebc9698f6',
  'GroupMember.ReadWrite.All': 'dbaae8cf-10b5-4b86-a4a1-f871c94c6695',
  'User.Read.All': 'df021288-bdef-4463-88db-98f22de89214',
  'User.ReadBasic.All': '97235f07-e226-4f63-ace3-39588e11d3a1',
  'User.ReadWrite.All': '741f803b-c850-494e-b5df-cde7c675a1ca',
};
const graphScopes = {
  openid: '37f7f235-527c-4136-accd-4a02d197296e',
  profile: '14dad69e-099b-42c9-810b-d002981feec1',
  email: '64a6cdd6-aab1-4aaf-94b8-3cc8405e90d0',
  offline_access: '7427e0e9-2fba-42fe-b0c0-848c9e6a8182',
  'User.Read': 'e1fe6dd8-ba31-4d61-89e7-88639da4683d',
  'User.ReadWrite': 'b4e74841-8e56-480b-be8b-910348b18b4c',
  'User.ReadBasic.All': 'b340eb25-3456-403f-be2f-af7a0d370277',
  'User.Read.All': 'a154be20-db9c-4678-8ab7-66f6cc099a59',
  'User.ReadWrite.All': '204e0828-b5ca-4ad8-b9f3-f32a958e7cc4',
  'Application.Read.All': 'c79f8feb-a9db-4090-85f9-90d820caa0eb',
  'Application.ReadWrite.All': 'bdfbf15f-ee85-4955-8675-146e8e5296b5',
  'AppRoleAssignment.ReadWrite.All': '84bccea3-f856-4a8a-967b-dbe0a3d53a64',
  'Group.Read.All': '5f8c59db-677d-491f-a6b8-5f174b11ec1d',
  'Group.ReadWrite.All': '4e46008b-f24c-477d-8fff-7bb4ec7aafe0',
  'GroupMember.Read.All': 'bc024368-1153-4739-b217-4326f2e966d0',
  'GroupMember.ReadWrite.All': 'f81125ac-d3b7-4573-a3b2-7099cc39df9e',
  'Directory.Read.All': '06da0dbc-49e2-44d2-8312-53f166ab848a',
  'Directory.ReadWrite.All': 'c5366453-9fb0-48a5-a156-24f0c49a4b84',
  'Directory.AccessAsUser.All': '0e263e50-5827-48a4-b97c-d940288653c7',
};
export const graphApplicationPermissions = Object.keys(graphAppRoles);
export const oidcScopes = new Set(['openid', 'profile', 'email', 'offline_access']);

const firstPartyResources = [
  { appId: graphAppId, displayName: 'Microsoft Graph', uris: [graphResource, 'https://graph.microsoft.com/', graphAppId],
    appRoles: Object.entries(graphAppRoles).map(([value, id]) => ({ id, value, displayName: value, description: value, allowedMemberTypes: ['Application'], isEnabled: true, origin: 'Application' })),
    scopes: Object.entries(graphScopes).map(([value, id]) => ({ id, value, type: /All$/.test(value) ? 'Admin' : 'User', isEnabled: true,
      adminConsentDisplayName: value, adminConsentDescription: value, userConsentDisplayName: value, userConsentDescription: value })) },
  { appId: '797f4846-ba00-4fd7-ba43-dac1f8f63013', displayName: 'Windows Azure Service Management API', uris: ['https://management.azure.com', 'https://management.core.windows.net'] },
  { appId: 'e406a681-f3d4-42a8-90b6-c2b029497af1', displayName: 'Azure Storage', uris: ['https://storage.azure.com'] },
  { appId: 'cfa8b339-82a2-471a-a3c9-0fc0be7a4093', displayName: 'Azure Key Vault', uris: ['https://vault.azure.net'] },
  { appId: '022907d3-0f1b-48f7-badc-1ba6abab6d66', displayName: 'Azure SQL Database', uris: ['https://database.windows.net'] },
  { appId: '7d312290-28c8-473c-a0ed-8e53749b6d6d', displayName: 'Azure Cognitive Services', uris: ['https://cognitiveservices.azure.com'] },
  { appId: '80369ed6-5f11-4dd9-bef3-692475845e77', displayName: 'Microsoft.EventHubs', uris: ['https://servicebus.azure.net', 'https://eventhubs.azure.net'] },
  { appId: '880da380-985e-4198-81b9-e05b1cc53158', displayName: 'Azure Cognitive Search', uris: ['https://search.azure.com'] },
];

export class DirectoryError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const badRequest = message => new DirectoryError(400, 'Request_BadRequest', message);
const notFound = id => new DirectoryError(404, 'Request_ResourceNotFound', `Resource '${id}' does not exist or one of its queried reference-property objects are not present.`);
const hash = value => createHash('sha256').update(String(value)).digest();
const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const trimSlash = value => withoutTrailing(lower(value), '/');
const strings = (value, name) => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item.length <= 2048)) throw badRequest(`Invalid value specified for property '${name}'.`);
  return [...value];
};
const isDate = value => typeof value === 'string' && !Number.isNaN(Date.parse(value));

function passwordHash(password) {
  const salt = randomBytes(16);
  return { salt, digest: scryptSync(password, salt, 32) };
}
function passwordMatches(stored, password) {
  if (!stored || typeof password !== 'string') return false;
  const digest = scryptSync(password, stored.salt, 32);
  return timingSafeEqual(digest, stored.digest);
}
function passwordComplex(password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 256) return false;
  return [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter(pattern => pattern.test(password)).length >= 3;
}

// Private fields start with an underscore and never leave the directory.
export const publicView = object => Object.fromEntries(Object.entries(object).filter(([key]) => !key.startsWith('_')));

function validateAppRoles(roles) {
  if (roles === undefined || roles === null) return [];
  if (!Array.isArray(roles)) throw badRequest("Invalid value specified for property 'appRoles'.");
  const seen = new Set();
  return roles.map(role => {
    const value = typeof role?.value === 'string' ? role.value : null;
    const types = strings(role?.allowedMemberTypes, 'allowedMemberTypes');
    if (!uuid.test(role?.id ?? '') || !value || /\s/.test(value) || !types.length || !types.every(type => ['User', 'Application'].includes(type)) || seen.has(lower(value))) {
      throw badRequest("Invalid value specified for property 'appRoles'.");
    }
    seen.add(lower(value));
    return { id: lower(role.id), value, displayName: role.displayName ?? value, description: role.description ?? value, allowedMemberTypes: types, isEnabled: role.isEnabled !== false, origin: 'Application' };
  });
}

function validateScopes(scopes) {
  if (scopes === undefined || scopes === null) return [];
  if (!Array.isArray(scopes)) throw badRequest("Invalid value specified for property 'oauth2PermissionScopes'.");
  return scopes.map(scope => {
    if (!uuid.test(scope?.id ?? '') || typeof scope.value !== 'string' || !scope.value || /\s/.test(scope.value) || oidcScopes.has(scope.value)) {
      throw badRequest("Invalid value specified for property 'oauth2PermissionScopes'.");
    }
    return { id: lower(scope.id), value: scope.value, type: scope.type === 'Admin' ? 'Admin' : 'User', isEnabled: scope.isEnabled !== false,
      adminConsentDisplayName: scope.adminConsentDisplayName ?? scope.value, adminConsentDescription: scope.adminConsentDescription ?? scope.value,
      userConsentDisplayName: scope.userConsentDisplayName ?? null, userConsentDescription: scope.userConsentDescription ?? null };
  });
}

function parseKeyCredential(input, existing) {
  if (input?.keyId && !input.key) {
    const kept = existing.find(item => lower(item.keyId) === lower(input.keyId));
    if (!kept) throw badRequest("Invalid value specified for property 'keyCredentials'.");
    return kept;
  }
  if (input?.type !== 'AsymmetricX509Cert' || input.usage !== 'Verify' || typeof input.key !== 'string' || input.key.length > 65536) {
    throw badRequest("Invalid value specified for property 'keyCredentials'. Only AsymmetricX509Cert keys with usage Verify are supported.");
  }
  let certificate;
  try { certificate = new X509Certificate(Buffer.from(input.key, 'base64')); }
  catch { throw badRequest("Invalid value specified for property 'keyCredentials'. The key is not a valid X.509 certificate."); }
  if (certificate.publicKey.asymmetricKeyType !== 'rsa' || certificate.publicKey.asymmetricKeyDetails.modulusLength < 2048) {
    throw badRequest("Invalid value specified for property 'keyCredentials'. An RSA key of at least 2048 bits is required.");
  }
  const thumbprint = value => Buffer.from(value.replaceAll(':', ''), 'hex');
  const sha1 = thumbprint(certificate.fingerprint), sha256 = thumbprint(certificate.fingerprint256);
  return { customKeyIdentifier: sha1.toString('base64'), displayName: typeof input.displayName === 'string' ? input.displayName : `CN=${certificate.subject.replace(/^CN=/, '')}`,
    endDateTime: new Date(certificate.validTo).toISOString(), keyId: uuid.test(input.keyId ?? '') ? lower(input.keyId) : randomUUID(),
    startDateTime: new Date(certificate.validFrom).toISOString(), type: 'AsymmetricX509Cert', usage: 'Verify', key: null,
    _der: certificate.raw.toString('base64'), _publicKey: certificate.publicKey, _x5t: sha1.toString('base64url'), _x5tS256: sha256.toString('base64url') };
}

/** In-memory tenant directory backing the local Entra authority and Microsoft Graph. */
export function createDirectory({ tenantId, domains, resources = [], tokenResources = [] }) {
  const applications = new Map(), servicePrincipals = new Map(), users = new Map(), groups = new Map(), assignments = new Map();
  const members = new Map();
  const verifiedDomains = domains.map(lower);

  const kindOf = id => users.has(id) ? 'user' : groups.has(id) ? 'group' : servicePrincipals.has(id) ? 'servicePrincipal' : applications.has(id) ? 'application' : null;
  const objectById = id => users.get(lower(id)) ?? groups.get(lower(id)) ?? servicePrincipals.get(lower(id)) ?? applications.get(lower(id)) ?? null;

  function resourcePrincipal(resource) {
    return { id: randomUUID(), appId: resource.appId, displayName: resource.displayName, accountEnabled: true, appRoleAssignmentRequired: false,
      appOwnerOrganizationId: 'f8cdef31-a31e-4b4a-93e4-5f571e91255a', servicePrincipalType: 'Application', servicePrincipalNames: [...resource.uris],
      appRoles: resource.appRoles ?? [], oauth2PermissionScopes: resource.scopes ?? [{ id: randomUUID(), value: 'user_impersonation', type: 'User', isEnabled: true,
        adminConsentDisplayName: `Access ${resource.displayName}`, adminConsentDescription: `Access ${resource.displayName}`, userConsentDisplayName: null, userConsentDescription: null }],
      tags: [], createdDateTime: now(), _firstParty: true, _uris: resource.uris };
  }
  for (const resource of [...firstPartyResources, ...resources]) {
    const principal = resourcePrincipal(resource);
    servicePrincipals.set(principal.id, principal);
  }
  const tokenPrincipals = tokenResources.map(resourcePrincipal);

  function application(key) {
    const found = typeof key === 'object' ? [...applications.values()].find(app => lower(app.appId) === lower(key.appId)) : applications.get(lower(key));
    if (!found) throw notFound(typeof key === 'object' ? key.appId : key);
    return found;
  }
  const applicationByAppId = appId => [...applications.values()].find(app => lower(app.appId) === lower(appId)) ?? null;
  const servicePrincipalByAppId = appId => [...servicePrincipals.values()].find(sp => lower(sp.appId) === lower(appId)) ?? null;

  function checkIdentifierUris(uris, appId, selfId) {
    for (const uri of uris) {
      let parsed;
      try { parsed = new URL(uri); } catch { throw badRequest("Invalid value specified for property 'identifierUris'."); }
      if (!['api:', 'https:'].includes(parsed.protocol) || parsed.search || parsed.hash) throw badRequest("Invalid value specified for property 'identifierUris'.");
      const clash = [...applications.values()].some(app => app.id !== selfId && app.identifierUris.some(other => trimSlash(other) === trimSlash(uri)))
        || [...servicePrincipals.values(), ...tokenPrincipals].some(sp => sp._firstParty && sp.servicePrincipalNames.some(other => trimSlash(other) === trimSlash(uri)));
      if (clash) throw badRequest('Another object with the same value for property identifierUris already exists.');
    }
    return uris;
  }

  const writableApplicationFields = new Set(['displayName', 'description', 'notes', 'identifierUris', 'appRoles', 'api', 'requiredResourceAccess', 'web', 'spa', 'publicClient',
    'isFallbackPublicClient', 'signInAudience', 'tags', 'keyCredentials', 'groupMembershipClaims', 'info', 'optionalClaims']);

  function applyApplication(app, body, creating) {
    for (const key of Object.keys(body)) {
      if (key.startsWith('@odata.')) continue;
      if (key === 'passwordCredentials' && creating && Array.isArray(body[key]) && body[key].length === 0) continue;
      if (key === 'passwordCredentials') throw badRequest('Updates to passwordCredentials are not supported. Use addPassword and removePassword.');
      if (!writableApplicationFields.has(key)) throw badRequest(`Property '${key}' is not supported on resource 'Application'.`);
    }
    if ('displayName' in body) {
      if (typeof body.displayName !== 'string' || !body.displayName.trim() || body.displayName.length > 256) throw badRequest("Invalid value specified for property 'displayName' of resource 'Application'.");
      app.displayName = body.displayName;
    }
    for (const key of ['description', 'notes']) if (key in body) app[key] = body[key] === null ? null : String(body[key]).slice(0, 1024);
    if ('identifierUris' in body) app.identifierUris = checkIdentifierUris(strings(body.identifierUris, 'identifierUris'), app.appId, app.id);
    if ('appRoles' in body) app.appRoles = validateAppRoles(body.appRoles);
    if ('api' in body) {
      const api = body.api ?? {};
      app.api = { acceptMappedClaims: api.acceptMappedClaims ?? null, knownClientApplications: strings(api.knownClientApplications, 'knownClientApplications'),
        oauth2PermissionScopes: validateScopes(api.oauth2PermissionScopes), preAuthorizedApplications: Array.isArray(api.preAuthorizedApplications) ? structuredClone(api.preAuthorizedApplications) : [],
        requestedAccessTokenVersion: api.requestedAccessTokenVersion ?? 2 };
    }
    if ('requiredResourceAccess' in body) {
      const list = body.requiredResourceAccess ?? [];
      if (!Array.isArray(list) || !list.every(item => typeof item?.resourceAppId === 'string' && Array.isArray(item.resourceAccess)
        && item.resourceAccess.every(access => uuid.test(access?.id ?? '') && ['Scope', 'Role'].includes(access.type)))) {
        throw badRequest("Invalid value specified for property 'requiredResourceAccess'.");
      }
      app.requiredResourceAccess = list.map(item => ({ resourceAppId: item.resourceAppId, resourceAccess: item.resourceAccess.map(access => ({ id: lower(access.id), type: access.type })) }));
    }
    for (const platform of ['web', 'spa', 'publicClient']) {
      if (!(platform in body)) continue;
      const redirectUris = strings(body[platform]?.redirectUris, 'redirectUris');
      for (const uri of redirectUris) {
        let parsed;
        try { parsed = new URL(uri); } catch { throw badRequest("Invalid value specified for property 'redirectUris'."); }
        if (parsed.hash || ['javascript:', 'data:', 'vbscript:'].includes(parsed.protocol)
          || platform !== 'publicClient' && parsed.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(parsed.hostname)) {
          throw badRequest("Invalid value specified for property 'redirectUris'.");
        }
      }
      app[platform] = platform === 'web' ? { redirectUris, homePageUrl: body.web?.homePageUrl ?? null, logoutUrl: body.web?.logoutUrl ?? null,
        implicitGrantSettings: { enableAccessTokenIssuance: false, enableIdTokenIssuance: false, ...(body.web?.implicitGrantSettings ?? {}) } } : { redirectUris };
    }
    if ('isFallbackPublicClient' in body) app.isFallbackPublicClient = body.isFallbackPublicClient === null ? null : Boolean(body.isFallbackPublicClient);
    if ('signInAudience' in body) {
      if (body.signInAudience !== 'AzureADMyOrg') throw badRequest("Only signInAudience 'AzureADMyOrg' is supported by the local directory.");
      app.signInAudience = body.signInAudience;
    }
    if ('tags' in body) app.tags = strings(body.tags, 'tags');
    if ('groupMembershipClaims' in body) {
      if (body.groupMembershipClaims !== null && !['None', 'SecurityGroup', 'All'].includes(body.groupMembershipClaims)) throw badRequest("Invalid value specified for property 'groupMembershipClaims'.");
      app.groupMembershipClaims = body.groupMembershipClaims;
    }
    for (const key of ['info', 'optionalClaims']) if (key in body) app[key] = body[key] === null ? null : structuredClone(body[key]);
    if ('keyCredentials' in body) {
      const list = body.keyCredentials ?? [];
      if (!Array.isArray(list) || list.length > 32) throw badRequest("Invalid value specified for property 'keyCredentials'.");
      app.keyCredentials = list.map(item => parseKeyCredential(item, app.keyCredentials));
    }
  }

  function createApplication(body) {
    const id = randomUUID();
    const app = { id, appId: randomUUID(), displayName: null, description: null, notes: null, createdDateTime: now(), deletedDateTime: null, identifierUris: [],
      signInAudience: 'AzureADMyOrg', publisherDomain: verifiedDomains[0], isFallbackPublicClient: null, groupMembershipClaims: null, tags: [], info: null, optionalClaims: null,
      appRoles: [], api: { acceptMappedClaims: null, knownClientApplications: [], oauth2PermissionScopes: [], preAuthorizedApplications: [], requestedAccessTokenVersion: 2 },
      requiredResourceAccess: [], web: { redirectUris: [], homePageUrl: null, logoutUrl: null, implicitGrantSettings: { enableAccessTokenIssuance: false, enableIdTokenIssuance: false } },
      spa: { redirectUris: [] }, publicClient: { redirectUris: [] }, keyCredentials: [], passwordCredentials: [], _federated: new Map() };
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('A request body is required.');
    if (typeof body.displayName !== 'string') throw badRequest("Property 'displayName' is required for resource 'Application'.");
    applyApplication(app, body, true);
    applications.set(id, app);
    return app;
  }

  function deleteServicePrincipal(id) {
    servicePrincipals.delete(id);
    for (const [key, assignment] of assignments) if (assignment.principalId === id || assignment.resourceId === id) assignments.delete(key);
    for (const set of members.values()) set.delete(id);
  }

  function deleteApplication(key) {
    const app = application(key);
    applications.delete(app.id);
    const sp = servicePrincipalByAppId(app.appId);
    if (sp) deleteServicePrincipal(sp.id);
  }

  function addPassword(key, input = {}, secretText = randomBytes(30).toString('base64url').replace(/[-_]/g, 'x').slice(0, 40)) {
    const app = application(key);
    if (app.passwordCredentials.length >= 32) throw badRequest('The application has too many password credentials.');
    const start = isDate(input.startDateTime) ? new Date(input.startDateTime) : new Date();
    const end = isDate(input.endDateTime) ? new Date(input.endDateTime) : new Date(start.getTime() + 2 * 365 * 24 * 3600 * 1000);
    if (end <= start) throw badRequest("Invalid value specified for property 'endDateTime'.");
    const credential = { customKeyIdentifier: null, displayName: typeof input.displayName === 'string' ? input.displayName.slice(0, 256) : null,
      endDateTime: end.toISOString(), hint: secretText.slice(0, 3), keyId: randomUUID(), secretText: null, startDateTime: start.toISOString(), _hash: hash(secretText) };
    app.passwordCredentials.push(credential);
    return { ...publicView(credential), secretText };
  }

  function removePassword(key, keyId) {
    const app = application(key);
    const index = app.passwordCredentials.findIndex(item => lower(item.keyId) === lower(keyId));
    if (index < 0) throw badRequest(`No password credential found with keyId '${keyId}'.`);
    app.passwordCredentials.splice(index, 1);
  }

  function secretMatches(app, secret) {
    if (typeof secret !== 'string' || !secret || secret.length > 1024) return false;
    const supplied = hash(secret), time = Date.now();
    let found = false;
    for (const credential of app.passwordCredentials) {
      const valid = Date.parse(credential.startDateTime) <= time && Date.parse(credential.endDateTime) > time;
      if (timingSafeEqual(credential._hash, supplied) && valid) found = true;
    }
    return found;
  }

  function certificateFor(app, header) {
    const time = Date.now();
    return app.keyCredentials.find(item => (header.x5t && item._x5t === header.x5t || header['x5t#S256'] && item._x5tS256 === header['x5t#S256'] || header.kid && lower(item.keyId) === lower(header.kid))
      && Date.parse(item.startDateTime) <= time && Date.parse(item.endDateTime) > time) ?? null;
  }

  function federatedCredentials(key) { return [...application(key)._federated.values()]; }
  function federatedCredential(key, credentialKey) {
    const app = application(key);
    const found = app._federated.get(lower(credentialKey)) ?? [...app._federated.values()].find(item => item.name === credentialKey);
    if (!found) throw notFound(credentialKey);
    return found;
  }
  function validateFederated(item) {
    if (typeof item.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/.test(item.name)) throw badRequest("Invalid value specified for property 'name' of resource 'FederatedIdentityCredential'.");
    if (typeof item.issuer !== 'string' || item.issuer.length > 600 || !/^https:\/\//i.test(item.issuer)) throw badRequest("Invalid value specified for property 'issuer' of resource 'FederatedIdentityCredential'.");
    if (typeof item.subject !== 'string' || !item.subject || item.subject.length > 600) throw badRequest("Invalid value specified for property 'subject' of resource 'FederatedIdentityCredential'.");
    if (!Array.isArray(item.audiences) || item.audiences.length !== 1 || typeof item.audiences[0] !== 'string' || !item.audiences[0] || item.audiences[0].length > 600) {
      throw badRequest("Invalid value specified for property 'audiences' of resource 'FederatedIdentityCredential'. Exactly one audience is required.");
    }
  }
  function createFederatedCredential(key, body = {}) {
    const app = application(key);
    const item = { id: randomUUID(), name: body.name, issuer: body.issuer, subject: body.subject, audiences: body.audiences ?? [tokenExchangeAudience], description: body.description ?? null };
    validateFederated(item);
    if (app._federated.size >= 20) throw badRequest('The application has reached the limit of 20 federated identity credentials.');
    const clash = [...app._federated.values()].find(other => other.name === item.name || other.issuer === item.issuer && other.subject === item.subject);
    if (clash) throw new DirectoryError(409, 'Request_MultipleObjectsWithSameKeyValue', 'A federated identity credential with the same name or the same issuer and subject already exists.');
    app._federated.set(item.id, item);
    return item;
  }
  function updateFederatedCredential(key, credentialKey, body = {}) {
    const app = application(key), existing = federatedCredential(key, credentialKey);
    if ('name' in body && body.name !== existing.name) throw badRequest("Property 'name' cannot be updated.");
    const next = { ...existing, ...Object.fromEntries(['issuer', 'subject', 'audiences', 'description'].filter(field => field in body).map(field => [field, body[field]])) };
    validateFederated(next);
    if ([...app._federated.values()].some(other => other.id !== next.id && other.issuer === next.issuer && other.subject === next.subject)) {
      throw new DirectoryError(409, 'Request_MultipleObjectsWithSameKeyValue', 'A federated identity credential with the same issuer and subject already exists.');
    }
    app._federated.set(next.id, next);
  }
  function deleteFederatedCredential(key, credentialKey) {
    const app = application(key), existing = federatedCredential(key, credentialKey);
    app._federated.delete(existing.id);
  }

  function servicePrincipalView(sp) {
    if (sp._firstParty) return publicView(sp);
    const app = applicationByAppId(sp.appId);
    return { ...publicView(sp), displayName: app?.displayName ?? sp.displayName, appRoles: structuredClone(app?.appRoles ?? []),
      oauth2PermissionScopes: structuredClone(app?.api.oauth2PermissionScopes ?? []), servicePrincipalNames: [sp.appId, ...(app?.identifierUris ?? [])] };
  }
  function servicePrincipal(key) {
    const found = typeof key === 'object' ? servicePrincipalByAppId(key.appId) : servicePrincipals.get(lower(key));
    if (!found) throw notFound(typeof key === 'object' ? key.appId : key);
    return found;
  }
  function createServicePrincipal(body = {}, { id = randomUUID() } = {}) {
    if (typeof body.appId !== 'string' || !body.appId) throw badRequest("Property 'appId' is required for resource 'ServicePrincipal'.");
    const app = applicationByAppId(body.appId);
    if (!app) throw badRequest(`The appId '${body.appId}' of the service principal does not reference a valid application object.`);
    if (servicePrincipalByAppId(app.appId)) throw new DirectoryError(409, 'Request_MultipleObjectsWithSameKeyValue', 'The service principal name is already present for the tenant.');
    const sp = { id: lower(id), appId: app.appId, displayName: app.displayName, accountEnabled: body.accountEnabled !== false, appRoleAssignmentRequired: Boolean(body.appRoleAssignmentRequired),
      appOwnerOrganizationId: tenantId, servicePrincipalType: 'Application', tags: strings(body.tags, 'tags'), createdDateTime: now() };
    servicePrincipals.set(sp.id, sp);
    return sp;
  }
  function updateServicePrincipal(key, body = {}) {
    const sp = servicePrincipal(key);
    if (sp._firstParty) throw new DirectoryError(403, 'Authorization_RequestDenied', 'Insufficient privileges to complete the operation.');
    for (const field of Object.keys(body)) {
      if (field === 'accountEnabled' || field === 'appRoleAssignmentRequired') sp[field] = Boolean(body[field]);
      else if (field === 'tags') sp.tags = strings(body.tags, 'tags');
      else if (!field.startsWith('@odata.')) throw badRequest(`Property '${field}' is not supported on resource 'ServicePrincipal'.`);
    }
  }

  function resourceRoles(resource) { return resource._firstParty ? resource.appRoles : applicationByAppId(resource.appId)?.appRoles ?? []; }
  function resourceScopes(resource) { return resource._firstParty ? resource.oauth2PermissionScopes : applicationByAppId(resource.appId)?.api.oauth2PermissionScopes ?? []; }

  function assignmentView(assignment) { return publicView(assignment); }
  function createAssignment({ principalId, resourceId, appRoleId }) {
    if (!uuid.test(principalId ?? '') || !uuid.test(resourceId ?? '') || !uuid.test(appRoleId ?? '')) throw badRequest('principalId, resourceId and appRoleId are required.');
    const kind = kindOf(lower(principalId));
    if (!['user', 'group', 'servicePrincipal'].includes(kind)) throw notFound(principalId);
    const resource = servicePrincipals.get(lower(resourceId));
    if (!resource) throw notFound(resourceId);
    const memberType = kind === 'servicePrincipal' ? 'Application' : 'User';
    const defaultAccess = lower(appRoleId) === '00000000-0000-0000-0000-000000000000' && memberType === 'User';
    const role = resourceRoles(resource).find(item => lower(item.id) === lower(appRoleId) && item.isEnabled && item.allowedMemberTypes.includes(memberType));
    if (!role && !defaultAccess) throw badRequest('Permission being assigned was not found on application');
    if ([...assignments.values()].some(item => item.principalId === lower(principalId) && item.resourceId === resource.id && item.appRoleId === lower(appRoleId))) {
      throw badRequest('Permission being assigned already exists on the object');
    }
    const principal = objectById(principalId);
    const assignment = { id: randomBytes(24).toString('base64url'), appRoleId: lower(appRoleId), createdDateTime: now(), deletedDateTime: null,
      principalDisplayName: principal.displayName, principalId: lower(principalId), principalType: { user: 'User', group: 'Group', servicePrincipal: 'ServicePrincipal' }[kind],
      resourceDisplayName: servicePrincipalView(resource).displayName, resourceId: resource.id };
    assignments.set(assignment.id, assignment);
    return assignment;
  }
  function deleteAssignment(id, predicate) {
    const assignment = assignments.get(id);
    if (!assignment || !predicate(assignment)) throw notFound(id);
    assignments.delete(id);
  }
  const assignmentsFor = predicate => [...assignments.values()].filter(predicate);

  function user(key) {
    const found = users.get(lower(key)) ?? [...users.values()].find(item => lower(item.userPrincipalName) === lower(key));
    if (!found) throw notFound(key);
    return found;
  }
  const userByName = name => [...users.values()].find(item => lower(item.userPrincipalName) === lower(name)) ?? null;
  function createUser(body = {}, { id = randomUUID(), allowNoPassword = false } = {}) {
    for (const field of ['displayName', 'mailNickname', 'userPrincipalName']) {
      if (typeof body[field] !== 'string' || !body[field].trim()) throw badRequest(`Invalid value specified for property '${field}' of resource 'User'.`);
    }
    if (typeof body.accountEnabled !== 'boolean') throw badRequest("Invalid value specified for property 'accountEnabled' of resource 'User'.");
    const password = body.passwordProfile?.password;
    if (!allowNoPassword || password !== undefined) {
      if (typeof password !== 'string') throw badRequest("Invalid value specified for property 'passwordProfile' of resource 'User'.");
      if (!passwordComplex(password)) throw badRequest('The specified password does not comply with password complexity requirements. Please provide a different password.');
    }
    const [local, domain] = body.userPrincipalName.split('@');
    if (!local || !domain || !verifiedDomains.includes(lower(domain))) {
      throw badRequest('The domain portion of the userPrincipalName property is invalid. You must use one of the verified domain names in your organization.');
    }
    if (userByName(body.userPrincipalName)) throw badRequest('Another object with the same value for property userPrincipalName already exists.');
    const item = { id: lower(id), accountEnabled: body.accountEnabled, displayName: body.displayName, mailNickname: body.mailNickname, userPrincipalName: body.userPrincipalName,
      givenName: body.givenName ?? null, surname: body.surname ?? null, jobTitle: body.jobTitle ?? null, mail: body.mail ?? null, mobilePhone: body.mobilePhone ?? null,
      officeLocation: body.officeLocation ?? null, preferredLanguage: body.preferredLanguage ?? null, businessPhones: strings(body.businessPhones, 'businessPhones'),
      userType: 'Member', createdDateTime: now(), _password: typeof password === 'string' ? passwordHash(password) : null };
    users.set(item.id, item);
    return item;
  }
  function deleteUser(key) {
    const item = user(key);
    users.delete(item.id);
    for (const set of members.values()) set.delete(item.id);
    for (const [id, assignment] of assignments) if (assignment.principalId === item.id) assignments.delete(id);
  }
  const userPasswordMatches = (item, password) => passwordMatches(item._password, password);

  function group(key) {
    const found = groups.get(lower(key));
    if (!found) throw notFound(key);
    return found;
  }
  function memberIdFromReference(reference) {
    const match = typeof reference === 'string' && /\/(?:directoryObjects|users|groups|servicePrincipals)\/([a-f0-9-]{36})$/i.exec(reference);
    if (!match) throw badRequest("Invalid object reference. Use an '@odata.id' that names a directory object.");
    return lower(match[1]);
  }
  function addMember(groupKey, memberId) {
    const target = group(groupKey), id = lower(memberId);
    if (!['user', 'group', 'servicePrincipal'].includes(kindOf(id))) throw notFound(memberId);
    if (id === target.id) throw badRequest('A group cannot be a member of itself.');
    const set = members.get(target.id);
    if (set.has(id)) throw badRequest("One or more added object references already exist for the following modified properties: 'members'.");
    set.add(id);
  }
  function removeMember(groupKey, memberId) {
    const target = group(groupKey);
    if (!members.get(target.id).delete(lower(memberId))) throw notFound(memberId);
  }
  function createGroup(body = {}) {
    if (typeof body.displayName !== 'string' || !body.displayName.trim()) throw badRequest("Invalid value specified for property 'displayName' of resource 'Group'.");
    if (typeof body.mailNickname !== 'string' || !/^[\x21-\x7e]{1,64}$/.test(body.mailNickname) || /[@()\\[\]";:<>,]/.test(body.mailNickname)) {
      throw badRequest("Invalid value specified for property 'mailNickname' of resource 'Group'.");
    }
    if (typeof body.mailEnabled !== 'boolean' || typeof body.securityEnabled !== 'boolean') throw badRequest("Properties 'mailEnabled' and 'securityEnabled' are required for resource 'Group'.");
    const groupTypes = strings(body.groupTypes, 'groupTypes');
    if (body.mailEnabled && !groupTypes.includes('Unified')) throw badRequest('Creating mail-enabled security groups is not supported. Create a Microsoft 365 group with groupTypes Unified.');
    const bindings = strings(body['members@odata.bind'], 'members@odata.bind').map(memberIdFromReference);
    for (const id of bindings) if (!['user', 'group', 'servicePrincipal'].includes(kindOf(id))) throw notFound(id);
    const item = { id: randomUUID(), displayName: body.displayName, description: body.description ?? null, mailEnabled: body.mailEnabled, mailNickname: body.mailNickname,
      securityEnabled: body.securityEnabled, groupTypes, mail: body.mailEnabled ? `${body.mailNickname}@${verifiedDomains[0]}` : null, visibility: body.visibility ?? null, createdDateTime: now() };
    groups.set(item.id, item);
    members.set(item.id, new Set(bindings));
    return item;
  }
  function deleteGroup(key) {
    const item = group(key);
    groups.delete(item.id);
    members.delete(item.id);
    for (const set of members.values()) set.delete(item.id);
    for (const [id, assignment] of assignments) if (assignment.principalId === item.id) assignments.delete(id);
  }
  const directMembers = groupKey => [...members.get(group(groupKey).id)].map(objectById).filter(Boolean);
  function transitiveMembers(groupKey) {
    const seen = new Set(), queue = [group(groupKey).id], found = [];
    while (queue.length) {
      for (const id of members.get(queue.shift()) ?? []) {
        if (seen.has(id)) continue;
        seen.add(id);
        found.push(id);
        if (groups.has(id)) queue.push(id);
      }
    }
    return found.map(objectById).filter(Boolean);
  }
  const directMemberOf = id => [...members].filter(([, set]) => set.has(lower(id))).map(([groupId]) => groups.get(groupId)).filter(Boolean);
  function transitiveMemberOf(id) {
    const seen = new Set(), queue = [lower(id)];
    while (queue.length) {
      const current = queue.shift();
      for (const [groupId, set] of members) if (set.has(current) && !seen.has(groupId)) { seen.add(groupId); queue.push(groupId); }
    }
    return [...seen].map(groupId => groups.get(groupId)).filter(Boolean);
  }

  // Identifiers match a service principal name, an application ID URI or an app ID, ignoring case and trailing slashes.
  function resourceFor(identifier) {
    const wanted = trimSlash(identifier);
    if (!wanted) return null;
    const tokenPrincipal = tokenPrincipals.find(sp => [sp.appId, ...sp._uris].some(name => trimSlash(name) === wanted));
    if (tokenPrincipal) return tokenPrincipal;
    for (const sp of servicePrincipals.values()) {
      const names = sp._firstParty ? [sp.appId, ...sp._uris] : [sp.appId, ...(applicationByAppId(sp.appId)?.identifierUris ?? [])];
      if (names.some(name => trimSlash(name) === wanted)) return sp;
    }
    return null;
  }
  const appRoleValues = (principalIds, resource) => {
    const ids = new Set(principalIds.map(lower)), roles = resourceRoles(resource);
    return [...new Set([...assignments.values()].filter(item => ids.has(item.principalId) && item.resourceId === resource.id)
      .map(item => roles.find(role => role.id === item.appRoleId && role.isEnabled)?.value).filter(Boolean))];
  };

  const maps = { applications, servicePrincipals, users, groups, assignments, members };
  // Certificate keys cannot be serialized, so they are read from the certificate again.
  const withKeys = (app, change) => ({ ...app, keyCredentials: app.keyCredentials.map(change) });
  function captureSnapshot() {
    return { ...maps, applications: new Map([...applications].map(([id, app]) => [id, withKeys(app, ({ _publicKey, ...item }) => item)])) };
  }
  function restoreSnapshot(saved) {
    for (const [name, map] of Object.entries(maps)) {
      map.clear();
      for (const [id, item] of saved[name]) map.set(id, item);
    }
    for (const [id, app] of applications) {
      applications.set(id, withKeys(app, item => ({ ...item, _publicKey: new X509Certificate(Buffer.from(item._der, 'base64')).publicKey })));
    }
  }

  return { tenantId, domains: verifiedDomains, captureSnapshot, restoreSnapshot, kindOf, objectById,
    application, applications: () => [...applications.values()], applicationByAppId, createApplication, updateApplication: (key, body) => applyApplication(application(key), body ?? {}, false),
    deleteApplication, addPassword, removePassword, secretMatches, certificateFor,
    federatedCredentials, federatedCredential, createFederatedCredential, updateFederatedCredential, deleteFederatedCredential,
    servicePrincipal, servicePrincipals: () => [...servicePrincipals.values()], servicePrincipalByAppId, servicePrincipalView, createServicePrincipal, updateServicePrincipal,
    deleteServicePrincipal: key => deleteServicePrincipal(servicePrincipal(key).id), resourceFor, resourceRoles, resourceScopes, appRoleValues,
    createAssignment, deleteAssignment, assignmentsFor, assignmentView,
    user, users: () => [...users.values()], userByName, createUser, deleteUser, userPasswordMatches,
    group, groups: () => [...groups.values()], createGroup, deleteGroup, addMember, removeMember, memberIdFromReference, directMembers, transitiveMembers, directMemberOf, transitiveMemberOf };
}
