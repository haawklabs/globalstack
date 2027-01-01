import assert from 'node:assert/strict';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import { createDirectory, graphAppId, graphResource, lower, oidcScopes, uuid } from './entra-directory.mjs';

const jwtBearer = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const deviceGrant = 'urn:ietf:params:oauth:grant-type:device_code';
const oboGrant = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const maxPending = 10000;

function reply(res, status, body, headers = {}) {
  const bytes = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', pragma: 'no-cache', 'content-length': bytes.length, ...headers });
  res.end(bytes);
}
const html = text => String(text).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
function page(res, status, title, body) {
  const bytes = Buffer.from(`<!doctype html><html><head><meta charset="utf-8"><title>${html(title)}</title></head><body>${body}</body></html>`);
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': bytes.length,
    'content-security-policy': "default-src 'none'; form-action *; script-src 'unsafe-inline'", 'x-frame-options': 'DENY' });
  res.end(bytes);
}

class OAuthError extends Error {
  constructor(status, error, code, message) { super(message); this.status = status; this.error = error; this.code = code; }
}
const oauth = (status, error, code, message) => new OAuthError(status, error, code, message);

function errorBody(error) {
  const trace = randomUUID(), correlation = randomUUID(), timestamp = new Date().toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, 'Z');
  const prefix = error.code ? `AADSTS${error.code}: ` : '';
  return { error: error.error, error_description: `${prefix}${error.message} Trace ID: ${trace} Correlation ID: ${correlation} Timestamp: ${timestamp}`,
    error_codes: error.code ? [error.code] : [], timestamp, trace_id: trace, correlation_id: correlation,
    ...(error.code ? { error_uri: `https://login.microsoftonline.com/error?code=${error.code}` } : {}) };
}

async function readForm(req) {
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') throw oauth(400, 'invalid_request', 900144, "The request body must contain the following parameter: 'grant_type'.");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw oauth(400, 'invalid_request', 90014, 'The request body is too large.');
    chunks.push(chunk);
  }
  const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  for (const key of new Set(form.keys())) if (form.getAll(key).length > 1) throw oauth(400, 'invalid_request', 90015, `The parameter '${key}' is duplicated.`);
  return form;
}

const pairwise = (oid, appId) => createHash('sha256').update(`${lower(oid)}:${lower(appId)}`).digest('base64url').slice(0, 43);
const sha256 = value => createHash('sha256').update(value).digest('base64url');
const decode = value => { try { return decodeURIComponent(value); } catch { throw oauth(400, 'invalid_request', 90014, 'A request value is not correctly percent-encoded.'); } };

/**
 * Local Microsoft Entra ID authority: login.microsoftonline.com v2.0 endpoints, token issuance for the in-memory directory,
 * and a trust ({ issuer, tenantId, subscriptionIds, jwks }) that workload token verifiers accept.
 */
export async function createEntraAuthority({ tenantId, subscriptionIds, tenantDomain = 'globalstack.onmicrosoft.com', issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`,
  publicUrl = null, tokenLifetimeSeconds = 3600, refreshTokenLifetimeSeconds = 90 * 24 * 3600, localUser = null, clients = [], externalIssuers = [], resources = [], tokenResources = [], interactive = true } = {}) {
  assert.ok(uuid.test(tenantId ?? ''), 'A tenant UUID is required');
  assert.ok(Array.isArray(subscriptionIds) && subscriptionIds.length && subscriptionIds.every(id => uuid.test(id)), 'Subscription UUIDs are required for the token trust');
  assert.ok(typeof tenantDomain === 'string' && /^[a-z0-9.-]+\.[a-z]+$/i.test(tenantDomain), 'A tenant domain is required');
  assert.ok(Number.isInteger(tokenLifetimeSeconds) && tokenLifetimeSeconds >= 300 && tokenLifetimeSeconds <= 86400, 'Token lifetime must be between 300 and 86400 seconds');
  assert.ok(Array.isArray(externalIssuers) && externalIssuers.every(item => /^https:\/\//.test(item?.issuer ?? '') && Array.isArray(item.jwks?.keys)),
    'External issuers need an HTTPS issuer and a JWKS');
  assert.ok(publicUrl === null || /^https?:\/\/[^/?#]+$/.test(publicUrl), 'publicUrl must be an origin');
  const tenant = lower(tenantId);
  const directory = createDirectory({ tenantId: tenant, domains: [tenantDomain], resources, tokenResources });
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const kid = randomBytes(20).toString('base64url');
  const jwk = { ...await exportJWK(publicKey), kid, alg: 'RS256', use: 'sig' };
  const trust = { issuer, tenantId: tenant, subscriptionIds: subscriptionIds.map(lower), jwks: { keys: [jwk] } };
  const ownKeys = createLocalJWKSet(trust.jwks);
  const external = externalIssuers.map(item => ({ issuer: item.issuer, keys: createLocalJWKSet(structuredClone(item.jwks)) }));
  const codes = new Map(), refreshTokens = new Map(), deviceCodes = new Map(), userCodes = new Map();
  const tenantNames = new Set([tenant, lower(tenantDomain), 'organizations', 'common']);

  let localUserId = null;
  if (localUser) {
    const created = directory.createUser({ accountEnabled: true, displayName: localUser.displayName ?? 'Local Developer', mailNickname: localUser.userPrincipalName.split('@')[0],
      userPrincipalName: localUser.userPrincipalName, ...(localUser.password ? { passwordProfile: { password: localUser.password } } : {}) },
    { id: localUser.id ?? randomUUID(), allowNoPassword: true });
    localUserId = created.id;
  }
  // Seeded clients (for example the documented local identity) get a secret and Microsoft Graph application roles.
  for (const client of clients) {
    assert.ok(uuid.test(client.appId ?? ''), 'Seeded clients need an appId UUID');
    const app = directory.createApplication({ displayName: client.displayName ?? 'GlobalStack client' });
    directory.application(app.id).appId = lower(client.appId);
    const sp = directory.createServicePrincipal({ appId: lower(client.appId) }, client.objectId ? { id: client.objectId } : {});
    if (client.clientSecret) {
      directory.addPassword(app.id, { displayName: 'seeded' }, client.clientSecret);
    }
    const graph = directory.servicePrincipalByAppId(graphAppId);
    for (const name of client.graphRoles ?? []) {
      const role = graph.appRoles.find(item => item.value === name);
      assert.ok(role, `Unknown Microsoft Graph application permission ${name}`);
      directory.createAssignment({ principalId: sp.id, resourceId: graph.id, appRoleId: role.id });
    }
  }

  const prune = map => {
    const time = Date.now();
    for (const [key, value] of map) if (value.expiresAt <= time) map.delete(key);
    if (map.size >= maxPending) throw oauth(503, 'temporarily_unavailable', 90033, 'Too many pending authorization requests.');
  };
  const baseUrl = req => {
    if (publicUrl) return publicUrl;
    const host = String(req.headers.host ?? '');
    return /^[a-z0-9.-]+(?::\d{1,5})?$|^\[[0-9a-f:]+\](?::\d{1,5})?$/i.test(host) ? `http://${host}` : 'http://127.0.0.1';
  };
  const tokenAudiences = req => [`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, `https://login.microsoftonline.com/${lower(tenantDomain)}/oauth2/v2.0/token`,
    `https://login.microsoftonline.com/${tenant}/oauth2/token`, issuer, `https://login.microsoftonline.com/${tenant}/`,
    `${baseUrl(req)}/${tenant}/oauth2/v2.0/token`, `${baseUrl(req)}/${lower(tenantDomain)}/oauth2/v2.0/token`];

  const sign = claims => new SignJWT(claims).setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid }).sign(privateKey);
  const isPublicApp = app => app.isFallbackPublicClient === true;
  const enabledSp = app => {
    const sp = directory.servicePrincipalByAppId(app.appId);
    if (!sp || !sp.accountEnabled) throw oauth(400, 'invalid_client', 7000229, `The client application ${app.appId} is missing service principal in the tenant ${tenant}.`);
    return sp;
  };

  async function authenticateClient(req, form, { allowPublic = false } = {}) {
    let clientId = form.get('client_id'), secret = form.get('client_secret');
    const basic = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(String(req.headers.authorization ?? ''));
    if (basic) {
      const decoded = Buffer.from(basic[1], 'base64').toString('utf8'), split = decoded.indexOf(':');
      if (split < 0) throw oauth(401, 'invalid_client', 7000215, 'Invalid client secret provided.');
      const basicId = decode(decoded.slice(0, split)), basicSecret = decode(decoded.slice(split + 1));
      if (clientId && lower(clientId) !== lower(basicId)) throw oauth(400, 'invalid_request', 90002, 'The client_id parameter does not match the Authorization header.');
      clientId = basicId;
      secret = basicSecret;
    }
    const assertion = form.get('client_assertion');
    if (!clientId && assertion) { try { clientId = decodeJwt(assertion).sub; } catch { clientId = null; } }
    if (!clientId) throw oauth(400, 'invalid_request', 900144, "The request body must contain the following parameter: 'client_id'.");
    const app = directory.applicationByAppId(clientId);
    if (!app) {
      throw oauth(400, 'unauthorized_client', 700016, `Application with identifier '${clientId}' was not found in the directory '${tenant}'. This can happen if the application has not been installed by the administrator of the tenant or consented to by any user in the tenant. You may have sent your authentication request to the wrong tenant.`);
    }
    if (secret !== null && secret !== undefined) {
      if (!directory.secretMatches(app, secret)) {
        throw oauth(401, 'invalid_client', 7000215, `Invalid client secret provided. Ensure the secret being sent in the request is the client secret value, not the client secret ID, for a secret added to app '${app.appId}'.`);
      }
      return { app, acr: '1', credential: 'secret' };
    }
    if (assertion) {
      if (form.get('client_assertion_type') !== jwtBearer) throw oauth(400, 'invalid_request', 7000213, `Invalid client assertion type. Expected '${jwtBearer}'.`);
      return clientAssertion(req, app, assertion);
    }
    if (allowPublic) return { app, acr: '0', credential: 'none' };
    throw oauth(401, 'invalid_client', 7000218, "The request body must contain the following parameter: 'client_assertion' or 'client_secret'.");
  }

  async function clientAssertion(req, app, assertion) {
    let header, claims;
    try { header = decodeProtectedHeader(assertion); claims = decodeJwt(assertion); }
    catch { throw oauth(401, 'invalid_client', 50027, 'Invalid JWT token. The client assertion is malformed.'); }
    if (claims.iss === app.appId && claims.sub === app.appId) {
      const certificate = directory.certificateFor(app, header);
      if (!certificate) throw oauth(401, 'invalid_client', 700027, `Client assertion failed signature validation. The key was not found on application '${app.appId}'.`);
      try {
        await jwtVerify(assertion, certificate._publicKey, { algorithms: ['RS256', 'PS256'], audience: tokenAudiences(req), issuer: app.appId, subject: app.appId, requiredClaims: ['exp'], maxTokenAge: '1d' });
      } catch (error) {
        if (error?.code === 'ERR_JWT_EXPIRED') throw oauth(401, 'invalid_client', 700024, 'Client assertion is not within its valid time range.');
        if (error?.code === 'ERR_JWT_CLAIM_VALIDATION_FAILED' && error.claim === 'aud') throw oauth(401, 'invalid_client', 700021, 'Client assertion audience claim does not match the token endpoint.');
        throw oauth(401, 'invalid_client', 700027, 'Client assertion failed signature validation.');
      }
      return { app, acr: '2', credential: 'certificate' };
    }
    const credentials = directory.federatedCredentials(app.id);
    const byIssuer = credentials.filter(item => item.issuer === claims.iss);
    if (!byIssuer.length) throw oauth(401, 'invalid_client', 700211, `No matching federated identity record found for presented assertion issuer '${claims.iss}'. Please check your federated identity credential Subject, Audience and Issuer against the presented assertion.`);
    const source = external.find(item => item.issuer === claims.iss);
    if (!source) throw oauth(401, 'invalid_client', 50166, `Request to External OIDC endpoint failed. The issuer '${claims.iss}' is not a configured trusted issuer.`);
    let verified;
    try { ({ payload: verified } = await jwtVerify(assertion, source.keys, { issuer: source.issuer, algorithms: ['RS256', 'RS384', 'RS512', 'PS256', 'ES256'], requiredClaims: ['exp', 'sub', 'aud'] })); }
    catch (error) {
      if (error?.code === 'ERR_JWT_EXPIRED') throw oauth(401, 'invalid_client', 700024, 'Client assertion is not within its valid time range.');
      throw oauth(401, 'invalid_client', 50013, 'Assertion failed signature validation.');
    }
    const bySubject = byIssuer.filter(item => item.subject === verified.sub);
    if (!bySubject.length) throw oauth(401, 'invalid_client', 700213, `No matching federated identity record found for presented assertion subject '${verified.sub}'. Please check your federated identity credential Subject, Audience and Issuer against the presented assertion.`);
    const audiences = [].concat(verified.aud);
    if (!bySubject.some(item => audiences.includes(item.audiences[0]))) {
      throw oauth(401, 'invalid_client', 70021, `No matching federated identity record found for presented assertion. Assertion Issuer: '${verified.iss}'. Assertion Subject: '${verified.sub}'. Assertion Audience: '${audiences.join(',')}'.`);
    }
    return { app, acr: '2', credential: 'federated' };
  }

  const invalidScope = value => oauth(400, 'invalid_scope', 70011, `The provided request must include a 'scope' input parameter. The provided value for the input parameter 'scope' is not valid. The scope '${value}' is not valid.`);
  const missingResource = identifier => oauth(400, 'invalid_resource', 500011, `The resource principal named ${identifier} was not found in the tenant named ${tenant}. This can happen if the application has not been installed by the administrator of the tenant or consented to by any user in the tenant. You might have sent your authentication request to the wrong tenant.`);

  // Graph tokens carry the Graph URI; first-party resources keep the identifier as requested; other applications use the app ID (v2 tokens).
  function audienceFor(resource, identifier) {
    if (resource.appId === graphAppId) return graphResource;
    if (resource._firstParty) return /^https:/i.test(identifier) ? identifier : resource._uris[0];
    return resource.appId;
  }

  function parseAppScope(text) {
    const parts = String(text ?? '').trim().split(/\s+/).filter(Boolean);
    if (parts.length !== 1 || !parts[0].endsWith('/.default')) throw invalidScope(text ?? '');
    const identifier = parts[0].slice(0, -'/.default'.length);
    const resource = directory.resourceFor(identifier);
    if (!resource) throw missingResource(identifier);
    return { resource, identifier };
  }

  function parseDelegatedScope(text, app) {
    const parts = String(text ?? '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length || parts.length > 64) throw invalidScope(text ?? '');
    const oidc = new Set(), requested = [];
    let resource = null, identifier = null;
    for (const part of parts) {
      if (oidcScopes.has(part)) { oidc.add(part); continue; }
      const slash = part.lastIndexOf('/');
      const prefix = slash > 0 ? part.slice(0, slash) : graphResource, name = slash > 0 ? part.slice(slash + 1) : part;
      const target = directory.resourceFor(prefix);
      if (!target) throw missingResource(prefix);
      if (resource && resource.id !== target.id) throw invalidScope(part);
      resource = target;
      identifier ??= prefix;
      requested.push(name);
    }
    resource ??= directory.resourceFor(graphResource);
    identifier ??= graphResource;
    const defined = directory.resourceScopes(resource).filter(item => item.isEnabled);
    const granted = new Set();
    for (const name of requested) {
      if (name === '.default') {
        // Auto-consent stands in for an admin grant of the app's statically configured delegated permissions.
        const configured = app.requiredResourceAccess.filter(item => lower(item.resourceAppId) === lower(resource.appId)).flatMap(item => item.resourceAccess)
          .filter(item => item.type === 'Scope').map(item => defined.find(scope => scope.id === item.id)?.value).filter(Boolean);
        const fallback = resource.appId === graphAppId ? ['User.Read'] : defined.map(scope => scope.value);
        for (const value of configured.length ? configured : fallback) granted.add(value);
        continue;
      }
      const scope = defined.find(item => lower(item.value) === lower(name));
      if (!scope) throw invalidScope(`${identifier}/${name}`);
      granted.add(scope.value);
    }
    if (!granted.size && resource.appId === graphAppId) granted.add('User.Read');
    return { oidc, resource, identifier, granted: [...granted] };
  }

  function groupsClaim(app, user) {
    if (!['SecurityGroup', 'All'].includes(app?.groupMembershipClaims)) return {};
    const ids = directory.transitiveMemberOf(user.id).filter(group => app.groupMembershipClaims === 'All' || group.securityEnabled).map(group => group.id);
    return ids.length > 200 ? { _claim_names: { groups: 'src1' } } : { groups: ids };
  }

  async function appToken(client, resource, identifier) {
    const sp = enabledSp(client.app);
    const time = Math.floor(Date.now() / 1000), roles = directory.appRoleValues([sp.id], resource);
    const resourceApp = directory.applicationByAppId(resource.appId);
    const token = await sign({ aud: audienceFor(resource, identifier), iss: issuer, iat: time, nbf: time, exp: time + tokenLifetimeSeconds,
      azp: client.app.appId, azpacr: client.acr, appid: client.app.appId, idtyp: 'app', oid: sp.id, sub: sp.id, tid: tenant,
      ...(roles.length ? { roles } : {}), ...(resourceApp ? groupsClaim(resourceApp, { id: sp.id }) : {}), uti: randomBytes(16).toString('base64url'), ver: '2.0' });
    return { token_type: 'Bearer', expires_in: tokenLifetimeSeconds, ext_expires_in: tokenLifetimeSeconds, access_token: token };
  }

  function activeUser(id) {
    const user = directory.users().find(item => item.id === lower(id));
    if (!user) throw oauth(400, 'invalid_grant', 50034, 'The user account does not exist in the directory.');
    if (!user.accountEnabled) throw oauth(400, 'invalid_grant', 50057, 'The user account is disabled.');
    return user;
  }

  async function userTokens({ client, user, scopeText, nonce = null, isPublic = false }) {
    const scope = parseDelegatedScope(scopeText, client.app);
    const time = Math.floor(Date.now() / 1000);
    const principalIds = [user.id, ...directory.transitiveMemberOf(user.id).map(group => group.id)];
    const roles = directory.appRoleValues(principalIds, scope.resource);
    const resourceApp = directory.applicationByAppId(scope.resource.appId);
    const isGraph = scope.resource.appId === graphAppId;
    const scp = [...scope.granted, ...(isGraph ? [...scope.oidc].filter(item => item !== 'offline_access') : [])];
    const access = await sign({ aud: audienceFor(scope.resource, scope.identifier), iss: issuer, iat: time, nbf: time, exp: time + tokenLifetimeSeconds,
      azp: client.app.appId, azpacr: client.acr, appid: client.app.appId, idtyp: 'user', name: user.displayName, oid: user.id, preferred_username: user.userPrincipalName,
      ...(roles.length ? { roles } : {}), scp: scp.join(' '), sub: pairwise(user.id, client.app.appId), tid: tenant, ...(resourceApp ? groupsClaim(resourceApp, user) : {}),
      uti: randomBytes(16).toString('base64url'), ver: '2.0' });
    const body = { token_type: 'Bearer', scope: scope.granted.map(value => isGraph ? value : `${scope.identifier}/${value}`).concat([...scope.oidc].filter(item => item !== 'offline_access')).join(' '),
      expires_in: tokenLifetimeSeconds, ext_expires_in: tokenLifetimeSeconds, access_token: access };
    if (scope.oidc.has('openid')) {
      body.id_token = await sign({ aud: client.app.appId, iss: issuer, iat: time, nbf: time, exp: time + tokenLifetimeSeconds, ...(nonce ? { nonce } : {}),
        ...(scope.oidc.has('profile') ? { name: user.displayName } : {}), oid: user.id, preferred_username: user.userPrincipalName,
        ...(scope.oidc.has('email') && user.mail ? { email: user.mail } : {}), sub: pairwise(user.id, client.app.appId), tid: tenant, ...groupsClaim(client.app, user), ver: '2.0' });
    }
    if (scope.oidc.has('offline_access')) {
      prune(refreshTokens);
      const refresh = randomBytes(48).toString('base64url');
      refreshTokens.set(sha256(refresh), { clientId: client.app.appId, userId: user.id, scopeText, isPublic, expiresAt: Date.now() + refreshTokenLifetimeSeconds * 1000 });
      body.refresh_token = refresh;
    }
    return body;
  }

  async function grantClientCredentials(req, form) {
    const client = await authenticateClient(req, form);
    const { resource, identifier } = parseAppScope(form.get('scope'));
    return appToken(client, resource, identifier);
  }

  async function grantAuthorizationCode(req, form) {
    const code = form.get('code');
    const entry = code ? codes.get(sha256(code)) : null;
    if (!entry) throw oauth(400, 'invalid_grant', 70000, 'The provided value for the input parameter \'code\' is not valid.');
    const client = await authenticateClient(req, form, { allowPublic: entry.isPublic });
    if (lower(client.app.appId) !== entry.clientId) throw oauth(400, 'invalid_grant', 70000, 'The provided authorization code was issued to a different client.');
    if (entry.redeemed) throw oauth(400, 'invalid_grant', 54005, 'OAuth2 Authorization code was already redeemed, please retry with a new valid code or use an existing refresh token.');
    if (entry.expiresAt <= Date.now()) throw oauth(400, 'invalid_grant', 70008, 'The provided authorization code or refresh token has expired due to inactivity. Send a new interactive authorization request for this user and resource.');
    if (form.get('redirect_uri') !== entry.redirectUri) throw oauth(400, 'invalid_grant', 50011, `The redirect URI '${form.get('redirect_uri') ?? ''}' specified in the request does not match the redirect URI used in the authorization request.`);
    if (entry.codeChallenge) {
      const verifier = form.get('code_verifier');
      if (!verifier) throw oauth(400, 'invalid_grant', 50148, 'The code_verifier does not match the code_challenge supplied in the authorization request for PKCE.');
      const computed = entry.codeChallengeMethod === 'S256' ? sha256(verifier) : verifier;
      if (computed !== entry.codeChallenge) throw oauth(400, 'invalid_grant', 501481, 'The Code_Verifier does not match the code_challenge supplied in the authorization request.');
    }
    entry.redeemed = true;
    return userTokens({ client, user: activeUser(entry.userId), scopeText: form.get('scope') || entry.scopeText, nonce: entry.nonce, isPublic: entry.isPublic });
  }

  async function grantRefreshToken(req, form) {
    const supplied = form.get('refresh_token');
    const entry = supplied ? refreshTokens.get(sha256(supplied)) : null;
    if (!entry) throw oauth(400, 'invalid_grant', 9002313, 'Invalid request. Request is malformed or invalid.');
    if (entry.expiresAt <= Date.now()) {
      refreshTokens.delete(sha256(supplied));
      throw oauth(400, 'invalid_grant', 70008, 'The provided authorization code or refresh token has expired due to inactivity. Send a new interactive authorization request for this user and resource.');
    }
    const client = await authenticateClient(req, form, { allowPublic: entry.isPublic });
    if (lower(client.app.appId) !== entry.clientId) throw oauth(400, 'invalid_grant', 70000, 'The refresh token was issued to a different client.');
    const requested = form.get('scope');
    const scopeText = requested ? `${requested}${/\boffline_access\b/.test(requested) ? '' : ' offline_access'}` : entry.scopeText;
    return userTokens({ client, user: activeUser(entry.userId), scopeText, isPublic: entry.isPublic });
  }

  async function grantDeviceCode(req, form) {
    const deviceCode = form.get('device_code');
    const entry = deviceCode ? deviceCodes.get(sha256(deviceCode)) : null;
    if (!entry) throw oauth(400, 'invalid_grant', 70000, 'The provided value for the input parameter \'device_code\' is not valid.');
    const app = directory.applicationByAppId(form.get('client_id') ?? '');
    const client = await authenticateClient(req, form, { allowPublic: Boolean(app && isPublicApp(app)) });
    if (lower(client.app.appId) !== entry.clientId) throw oauth(400, 'invalid_grant', 70000, 'The device code was issued to a different client.');
    if (entry.expiresAt <= Date.now()) {
      deviceCodes.delete(sha256(deviceCode));
      userCodes.delete(entry.userCode);
      throw oauth(400, 'expired_token', 70019, 'Verification code expired.');
    }
    if (entry.status === 'pending') throw oauth(400, 'authorization_pending', 70016, 'OAuth 2.0 device flow error. Authorization is pending. Continue polling.');
    deviceCodes.delete(sha256(deviceCode));
    userCodes.delete(entry.userCode);
    if (entry.status === 'declined') throw oauth(400, 'authorization_declined', 70000, 'The end user denied the authorization request.');
    return userTokens({ client, user: activeUser(entry.userId), scopeText: entry.scopeText, isPublic: client.acr === '0' });
  }

  async function grantOnBehalfOf(req, form) {
    if (form.get('requested_token_use') !== 'on_behalf_of') throw oauth(400, 'invalid_request', 900144, "The request body must contain the following parameter: 'requested_token_use'.");
    const client = await authenticateClient(req, form);
    let claims;
    try {
      ({ payload: claims } = await jwtVerify(form.get('assertion') ?? '', ownKeys, { issuer, algorithms: ['RS256'],
        audience: [client.app.appId, ...client.app.identifierUris], requiredClaims: ['exp', 'oid', 'tid'] }));
    } catch {
      throw oauth(400, 'invalid_grant', 50013, 'Assertion failed signature validation, is expired, or was not issued for this application.');
    }
    if (typeof claims.scp !== 'string' || lower(claims.tid) !== tenant) throw oauth(400, 'invalid_grant', 50013, 'The assertion is not a delegated user token for this tenant.');
    return userTokens({ client, user: activeUser(claims.oid), scopeText: form.get('scope') });
  }

  async function grantPassword(req, form) {
    const app = directory.applicationByAppId(form.get('client_id') ?? '');
    const client = await authenticateClient(req, form, { allowPublic: Boolean(app && isPublicApp(app)) });
    const user = directory.userByName(form.get('username') ?? '');
    if (!user) throw oauth(400, 'invalid_grant', 50034, 'The user account does not exist in the directory.');
    if (!directory.userPasswordMatches(user, form.get('password'))) throw oauth(400, 'invalid_grant', 50126, 'Error validating credentials due to invalid username or password.');
    return userTokens({ client, user: activeUser(user.id), scopeText: form.get('scope'), isPublic: client.acr === '0' });
  }

  const grants = { client_credentials: grantClientCredentials, authorization_code: grantAuthorizationCode, refresh_token: grantRefreshToken,
    [deviceGrant]: grantDeviceCode, [oboGrant]: grantOnBehalfOf, password: grantPassword };

  async function token(req, res) {
    if (req.method !== 'POST') throw oauth(405, 'invalid_request', 900561, 'The endpoint only accepts POST requests.');
    const form = await readForm(req);
    const grant = form.get('grant_type');
    if (!grant) throw oauth(400, 'invalid_request', 900144, "The request body must contain the following parameter: 'grant_type'.");
    const handler = grants[grant];
    if (!handler) throw oauth(400, 'unsupported_grant_type', 70003, `The app requested an unsupported grant type '${grant}'.`);
    reply(res, 200, await handler(req, form));
  }

  function redirectChannel(app, redirectUri) {
    if (app.web.redirectUris.includes(redirectUri)) return 'web';
    if (app.spa.redirectUris.includes(redirectUri)) return 'spa';
    if (app.publicClient.redirectUris.includes(redirectUri)) return 'public';
    return null;
  }

  function finishAuthorize(res, redirectUri, mode, params) {
    const values = Object.entries(params).filter(([, value]) => value !== null && value !== undefined);
    if (mode === 'form_post') {
      const inputs = values.map(([key, value]) => `<input type="hidden" name="${html(key)}" value="${html(value)}">`).join('');
      return page(res, 200, 'Working...', `<form method="post" action="${html(redirectUri)}">${inputs}<noscript><button type="submit">Continue</button></noscript></form><script>document.forms[0].submit()</script>`);
    }
    const target = new URL(redirectUri), encoded = new URLSearchParams(values);
    if (mode === 'fragment') target.hash = encoded.toString();
    else for (const [key, value] of encoded) target.searchParams.append(key, value);
    res.writeHead(302, { location: target.toString(), 'cache-control': 'no-store' });
    res.end();
  }

  function authorize(req, res, url) {
    if (req.method !== 'GET') throw oauth(405, 'invalid_request', 900561, 'The authorize endpoint only accepts GET requests locally.');
    const params = url.searchParams;
    const fail = (status, code, message) => page(res, status, 'Sign in error', `<h1>Sorry, but we are having trouble signing you in.</h1><p>AADSTS${code}: ${html(message)}</p>`);
    const app = directory.applicationByAppId(params.get('client_id') ?? '');
    if (!app) return fail(400, 700016, `Application with identifier '${params.get('client_id') ?? ''}' was not found in the directory '${tenant}'.`);
    const registered = [...app.web.redirectUris, ...app.spa.redirectUris, ...app.publicClient.redirectUris];
    const redirectUri = params.get('redirect_uri') ?? (registered.length === 1 ? registered[0] : null);
    const channel = redirectUri ? redirectChannel(app, redirectUri) : null;
    if (!channel) return fail(400, 50011, `The redirect URI '${redirectUri ?? ''}' specified in the request does not match the redirect URIs configured for the application '${app.appId}'.`);
    const mode = params.get('response_mode') ?? 'query', state = params.get('state');
    if (!['query', 'fragment', 'form_post'].includes(mode)) return fail(400, 900144, "The provided value for the input parameter 'response_mode' is not valid.");
    const deny = (error, code, message) => finishAuthorize(res, redirectUri, mode, { error, error_description: `AADSTS${code}: ${message}`, error_uri: `https://login.microsoftonline.com/error?code=${code}`, state });
    if (params.get('response_type') !== 'code') return deny('unsupported_response_type', 700054, "The local authority supports response_type 'code' only.");
    try { parseDelegatedScope(params.get('scope'), app); }
    catch (error) { return deny(error.error ?? 'invalid_scope', error.code ?? 70011, error.message); }
    const isPublic = channel !== 'web' || isPublicApp(app);
    const challenge = params.get('code_challenge'), method = params.get('code_challenge_method') ?? (challenge ? 'plain' : null);
    if (challenge && (!/^[A-Za-z0-9._~-]{43,128}$/.test(challenge) || !['S256', 'plain'].includes(method))) return deny('invalid_request', 501491, 'Invalid code_challenge or code_challenge_method.');
    if (isPublic && (!challenge || method !== 'S256')) return deny('invalid_request', 9002325, 'Proof Key for Code Exchange (S256) is required for public client authorization code redemption.');
    const hinted = params.get('login_hint') ? directory.userByName(params.get('login_hint')) : null;
    const user = hinted ?? (localUserId ? directory.users().find(item => item.id === localUserId) : null);
    if (!user || !user.accountEnabled) return deny('login_required', 50058, 'A silent sign-in request was sent but no user is signed in.');
    prune(codes);
    const code = randomBytes(48).toString('base64url');
    codes.set(sha256(code), { clientId: lower(app.appId), userId: user.id, redirectUri, scopeText: params.get('scope'), nonce: params.get('nonce'),
      codeChallenge: challenge, codeChallengeMethod: method, isPublic, expiresAt: Date.now() + 10 * 60 * 1000, redeemed: false });
    finishAuthorize(res, redirectUri, mode, { code, state, session_state: randomUUID() });
  }

  async function deviceAuthorization(req, res) {
    if (req.method !== 'POST') throw oauth(405, 'invalid_request', 900561, 'The endpoint only accepts POST requests.');
    const form = await readForm(req);
    const app = directory.applicationByAppId(form.get('client_id') ?? '');
    if (!app) throw oauth(400, 'unauthorized_client', 700016, `Application with identifier '${form.get('client_id') ?? ''}' was not found in the directory '${tenant}'.`);
    parseDelegatedScope(form.get('scope'), app);
    prune(deviceCodes);
    const deviceCode = randomBytes(48).toString('base64url');
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let userCode;
    do { userCode = Array.from({ length: 9 }, () => alphabet[randomInt(alphabet.length)]).join(''); } while (userCodes.has(userCode));
    const expiresIn = 900, verification = `${baseUrl(req)}/globalstack/devicelogin`;
    const entry = { clientId: lower(app.appId), scopeText: form.get('scope'), status: 'pending', userId: null, userCode, expiresAt: Date.now() + expiresIn * 1000 };
    deviceCodes.set(sha256(deviceCode), entry);
    userCodes.set(userCode, entry);
    reply(res, 200, { user_code: userCode, device_code: deviceCode, verification_uri: verification, expires_in: expiresIn, interval: 5,
      message: `To sign in, use a web browser to open the page ${verification} and enter the code ${userCode} to authenticate.` });
  }

  async function deviceLogin(req, res) {
    if (req.method === 'GET') {
      return page(res, 200, 'Enter code', '<h1>Enter code</h1><form method="post"><input name="user_code" autocomplete="off"><input name="login_hint" placeholder="user (optional)">'
        + '<button name="decision" value="approve">Approve</button><button name="decision" value="deny">Deny</button></form>');
    }
    if (req.method !== 'POST') throw oauth(405, 'invalid_request', 900561, 'Unsupported method.');
    const form = await readForm(req);
    const entry = userCodes.get(String(form.get('user_code') ?? '').trim().toUpperCase());
    if (!entry || entry.expiresAt <= Date.now() || entry.status !== 'pending') throw oauth(400, 'invalid_grant', 70000, 'The code is not valid or has expired.');
    if (form.get('decision') === 'deny') { entry.status = 'declined'; return reply(res, 200, { status: 'declined' }); }
    const hinted = form.get('login_hint') ? directory.userByName(form.get('login_hint')) : null;
    if (form.get('login_hint') && !hinted) throw oauth(400, 'invalid_grant', 50034, 'The user account does not exist in the directory.');
    const user = hinted ?? (localUserId ? directory.users().find(item => item.id === localUserId) : null);
    if (!user || !user.accountEnabled) throw oauth(400, 'invalid_grant', 50058, 'No local user is configured to approve the request.');
    entry.status = 'approved';
    entry.userId = user.id;
    reply(res, 200, { status: 'approved', userPrincipalName: user.userPrincipalName });
  }

  function metadata(req, res, segment) {
    const base = `${baseUrl(req)}/${segment}`;
    const templated = ['common', 'organizations'].includes(segment);
    reply(res, 200, {
      token_endpoint: `${base}/oauth2/v2.0/token`, token_endpoint_auth_methods_supported: ['client_secret_post', 'private_key_jwt', 'client_secret_basic'],
      jwks_uri: `${base}/discovery/v2.0/keys`, response_modes_supported: ['query', 'fragment', 'form_post'], subject_types_supported: ['pairwise'],
      id_token_signing_alg_values_supported: ['RS256'], response_types_supported: ['code'], scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
      issuer: templated ? 'https://login.microsoftonline.com/{tenantid}/v2.0' : issuer, request_uri_parameter_supported: false,
      userinfo_endpoint: 'https://graph.microsoft.com/oidc/userinfo', authorization_endpoint: `${base}/oauth2/v2.0/authorize`,
      device_authorization_endpoint: `${base}/oauth2/v2.0/devicecode`, http_logout_supported: true, frontchannel_logout_supported: true,
      end_session_endpoint: `${base}/oauth2/v2.0/logout`, claims_supported: ['sub', 'iss', 'aud', 'exp', 'iat', 'nonce', 'preferred_username', 'name', 'tid', 'ver', 'oid', 'email'],
      code_challenge_methods_supported: ['plain', 'S256'], tenant_region_scope: null, cloud_instance_name: 'microsoftonline.com', cloud_graph_host_name: 'graph.windows.net',
      msgraph_host: 'graph.microsoft.com', rbac_url: 'https://pas.windows.net',
    }, { 'access-control-allow-origin': '*' });
  }

  async function handle(req, res) {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { throw oauth(400, 'invalid_request', 90014, 'Malformed request URL.'); }
    if (url.pathname === '/discovery/v2.0/keys' || url.pathname === '/discovery/keys') return reply(res, 200, structuredClone(trust.jwks), { 'access-control-allow-origin': '*' });
    // These sign in any user without a password.
    if (!interactive && /\/(devicelogin|authorize|devicecode)$/i.test(url.pathname)) {
      throw oauth(501, 'unsupported_response_type', null, 'Interactive sign-in is off, because role checks are on. Use a client credential or a password.');
    }
    if (url.pathname === '/globalstack/devicelogin') return deviceLogin(req, res);
    const match = /^\/([^/]+)(\/.*)$/.exec(url.pathname);
    if (!match) throw oauth(404, 'invalid_request', 90002, 'Unknown endpoint.');
    const segment = lower(decode(match[1])), rest = match[2];
    if (!tenantNames.has(segment)) {
      throw oauth(400, 'invalid_tenant', 90002, `Tenant '${segment}' not found. Check to make sure you have the correct tenant ID and are signing into the correct cloud.`);
    }
    if (rest === '/v2.0/.well-known/openid-configuration') return metadata(req, res, segment);
    if (rest === '/discovery/v2.0/keys') return reply(res, 200, structuredClone(trust.jwks), { 'access-control-allow-origin': '*' });
    if (rest === '/oauth2/v2.0/token') return token(req, res);
    if (rest === '/oauth2/v2.0/authorize') return authorize(req, res, url);
    if (rest === '/oauth2/v2.0/devicecode') return deviceAuthorization(req, res);
    throw oauth(404, 'invalid_request', 90002, 'Unknown endpoint.');
  }

  function handler() {
    return (req, res) => handle(req, res).catch(error => {
      if (res.headersSent) { res.destroy(); return; }
      if (error instanceof OAuthError) return reply(res, error.status, errorBody(error), error.status === 401 ? { 'www-authenticate': 'Basic realm="login.microsoftonline.com"' } : {});
      if (error?.status && error.code) return reply(res, error.status, errorBody(oauth(error.status, 'invalid_request', 90014, error.message)));
      reply(res, 500, errorBody(oauth(500, 'server_error', 90033, 'The local authority failed to process the request.')));
    });
  }

  async function verifyAccessToken(token, audiences) {
    const { payload } = await jwtVerify(token, ownKeys, { issuer, audience: audiences, algorithms: ['RS256'], requiredClaims: ['exp', 'nbf', 'iat', 'oid', 'tid'] });
    if (lower(payload.tid) !== tenant) throw new Error('Token tenant mismatch');
    return payload;
  }

  return { trust: structuredClone(trust), issuer, tenantId: tenant, tenantDomain: lower(tenantDomain), directory, handler, verifyAccessToken, localUserId,
    dispose() { codes.clear(); refreshTokens.clear(); deviceCodes.clear(); userCodes.clear(); } };
}

/** Adds the authority's trust to a data plane's configured token trusts. */
export function withEntraTrust(trusts, authority) {
  const list = Array.isArray(trusts) ? trusts : [];
  return authority ? [...list, structuredClone(authority.trust)] : list;
}
