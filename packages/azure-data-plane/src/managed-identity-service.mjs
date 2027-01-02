import assert from 'node:assert/strict';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createLocalJWKSet, generateKeyPair, exportJWK, jwtVerify, SignJWT } from 'jose';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const lower = value => String(value ?? '').toLowerCase();
const selectors = ['client_id', 'principal_id', 'object_id', 'mi_res_id'];
const queryNames = new Set(['resource', 'api-version', ...selectors]);
const resourcePattern = /^\/subscriptions\/([a-f0-9-]+)\/resourceGroups\/[^/?#]+\/providers\/(Microsoft\.Web\/sites|Microsoft\.App\/containerApps)\/[^/?#]+$/i;

function reply(res, status, body) {
  const bytes = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', pragma: 'no-cache',
    'content-length': bytes.length });
  res.end(bytes);
}

function safeResource(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return ['https:', 'api:'].includes(url.protocol) && Boolean(url.hostname)
      && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

// This broker is a local platform service. Its signing key stays in memory and
// is never handed to the workload or accepted as an Azure/Entra signing key.
export async function createManagedIdentityService({ store, tenantId, subscriptionIds,
  issuer = 'https://identity.globalstack.test/', audiences = ['https://storage.azure.com', 'https://storage.azure.com/'],
  tokenLifetimeSeconds = 300, applicationAudiences = [], applicationIssuer = null, federatedCredentials = [], delegatedTrusts = [] } = {}) {
  // applicationIssuer: issuer for tokens whose audience is an application (api://<uuid>), as Entra issues them.
  // federatedCredentials: [{ clientId, principalId }] app registrations that trust a managed identity (client assertion).
  // delegatedTrusts: [{ issuer, jwks, audiences }] user tokens accepted as the assertion of an on-behalf-of grant.
  assert.ok(applicationIssuer === null || safeResource(applicationIssuer) && applicationIssuer.startsWith('https:'));
  assert.ok(Array.isArray(federatedCredentials) && federatedCredentials.every(item => uuid.test(item.clientId ?? '') && uuid.test(item.principalId ?? '')));
  assert.ok(Array.isArray(delegatedTrusts) && delegatedTrusts.every(item => safeResource(item.issuer) && Array.isArray(item.jwks?.keys) && Array.isArray(item.audiences)));
  assert.ok(store?.resources instanceof Map, 'Managed identity needs the live resource store');
  assert.ok(uuid.test(tenantId) && Array.isArray(subscriptionIds) && subscriptionIds.length
    && subscriptionIds.every(id => typeof id === 'string' && uuid.test(id)), 'Tenant and subscription UUIDs are required');
  assert.ok(safeResource(issuer) && issuer.startsWith('https:'), 'An HTTPS issuer is required');
  assert.ok(Array.isArray(audiences) && audiences.length > 0 && audiences.length <= 32 && audiences.every(safeResource),
    'Managed identity audiences must be explicit resource URIs');
  assert.ok(Number.isInteger(tokenLifetimeSeconds) && tokenLifetimeSeconds >= 60 && tokenLifetimeSeconds <= 3600,
    'Token lifetime must be between 60 and 3600 seconds');
  assert.ok(Array.isArray(applicationAudiences) && applicationAudiences.length <= 16 && applicationAudiences.every(value => typeof value === 'string' && uuid.test(value)),
    'Application audiences must be explicit UUIDs');
  // Entra accepts an application audience as its api:// URI or its bare application ID.
  const appAudiences = new Map(applicationAudiences.flatMap(value => [[`api://${value}`, value], [value, value]]));
  const subscriptions = new Set(subscriptionIds.map(lower)), allowedAudiences = new Set([...audiences, ...appAudiences.keys()]);
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const kid = randomUUID(), jwk = { ...await exportJWK(publicKey), kid, alg: 'RS256', use: 'sig' };
  const trust = { issuer, tenantId, subscriptionIds: [...subscriptions], jwks: { keys: [jwk] } };
  const bindings = new Map(), clientIds = new Map();
  let disposed = false;

  function identityFor(site, params) {
    const type = String(site.identity?.type ?? '').split(',').map(value => value.trim().toLowerCase());
    const selected = selectors.filter(name => params.has(name));
    if (selected.length > 1) return null;
    if (selected.length === 0) {
      if (!type.includes('systemassigned')) return null;
      const { principalId, tenantId: identityTenant } = site.identity;
      if (!uuid.test(principalId) || lower(identityTenant) !== lower(tenantId)) return null;
      // ARM does not return the system identity's application client ID. Keep a
      // runtime-local opaque value stable for this principal's token responses.
      if (!clientIds.has(principalId)) clientIds.set(principalId, randomUUID());
      return { principalId, tenantId: identityTenant, clientId: clientIds.get(principalId) };
    }
    if (!type.includes('userassigned')) return null;
    const selector = selected[0], value = lower(params.get(selector));
    if (!value) return null;
    for (const id of Object.keys(site.identity.userAssignedIdentities ?? {})) {
      const identity = store.resources.get(lower(id));
      if (lower(identity?.type) !== 'microsoft.managedidentity/userassignedidentities') continue;
      const properties = identity.properties ?? {};
      if (!uuid.test(properties.principalId) || !uuid.test(properties.clientId) || lower(properties.tenantId) !== lower(tenantId)) continue;
      const candidate = selector === 'mi_res_id' ? id : selector === 'client_id' ? properties.clientId : properties.principalId;
      if (lower(candidate) === value) return { ...properties, resourceId: id };
    }
    return null;
  }

  function bind(appResourceId, { allowsAudience } = {}) {
    assert.ok(!disposed, 'Managed identity service is disposed');
    const match = resourcePattern.exec(appResourceId);
    assert.ok(match && uuid.test(match[1]) && subscriptions.has(lower(match[1])), 'A workload in an allowed subscription is required');
    const id = lower(appResourceId), site = store.resources.get(id);
    assert.ok(site && ['microsoft.web/sites', 'microsoft.app/containerapps'].includes(lower(site.type)), 'The workload must exist before binding its identity');
    // Binding again rotates the platform header and revokes the older handler.
    bindings.get(id)?.revoke();
    const secret = randomBytes(32).toString('hex'), secretBytes = Buffer.from(secret);
    let revoked = false, inFlight = 0;
    const binding = {
      identityHeader: secret,
      revoke() { revoked = true; if (bindings.get(id) === binding) bindings.delete(id); },
      async handler(req, res) {
        const deny = (status, error) => reply(res, status, { error });
        const supplied = Buffer.from(typeof req.headers['x-identity-header'] === 'string' ? req.headers['x-identity-header'] : '');
        if (disposed || revoked || supplied.length !== secretBytes.length || !timingSafeEqual(supplied, secretBytes)) return deny(403, 'identity_unavailable');
        if (req.method !== 'GET') return deny(405, 'method_not_allowed');
        if (String(req.url).length > 4096) return deny(400, 'invalid_request');
        let url;
        try { url = new URL(req.url, 'http://localhost'); } catch { return deny(400, 'invalid_request'); }
        if (url.pathname !== '/MSI/token') return deny(404, 'not_found');
        if ([...url.searchParams.keys()].some(name => !queryNames.has(name) || url.searchParams.getAll(name).length !== 1)
          || url.searchParams.get('api-version') !== '2019-08-01') return deny(400, 'invalid_request');
        const audience = url.searchParams.get('resource');
        const sharedAudience = allowedAudiences.has(audience);
        if (!sharedAudience && !allowsAudience) return deny(501, 'resource_not_supported');
        const current = store.resources.get(id);
        if (!current || !['microsoft.web/sites', 'microsoft.app/containerapps'].includes(lower(current.type))) return deny(403, 'identity_unavailable');
        const identity = identityFor(current, url.searchParams);
        if (!sharedAudience && !allowsAudience(current, audience, identity)) return deny(501, 'resource_not_supported');
        if (!identity) return deny(400, 'identity_not_found');
        if (inFlight >= 8) return deny(429, 'too_many_requests');
        inFlight++;
        try {
          const now = Math.floor(Date.now() / 1000), expiry = now + tokenLifetimeSeconds;
          const token = await new SignJWT({ iss: appAudiences.has(audience) && applicationIssuer ? applicationIssuer : issuer, aud: appAudiences.get(audience) ?? audience, tid: tenantId, oid: identity.principalId,
            ...(appAudiences.has(audience) ? { azp: identity.clientId, ver: '2.0' } : {}),
            appid: identity.clientId, idtyp: 'app', xms_mirid: identity.resourceId ?? appResourceId, iat: now, nbf: now, exp: expiry })
            .setProtectedHeader({ alg: 'RS256', kid, typ: 'JWT' }).sign(privateKey);
          // Signing yields to the event loop. Do not return a token if the
          // workload was removed or the binding revoked while it was in flight.
          const latest = store.resources.get(id), latestIdentity = latest && identityFor(latest, url.searchParams);
          if (disposed || revoked || lower(latestIdentity?.principalId) !== lower(identity.principalId)) return deny(403, 'identity_unavailable');
          if (!sharedAudience && !allowsAudience(latest, audience, latestIdentity)) return deny(501, 'resource_not_supported');
          reply(res, 200, { access_token: token, expires_on: String(expiry), resource: audience, token_type: 'Bearer', client_id: identity.clientId });
        } catch { deny(500, 'identity_service_error'); }
        finally { inFlight--; }
      },
    };
    bindings.set(id, binding);
    return binding;
  }

  // Entra token endpoint subset: the OAuth2 jwt-bearer on-behalf-of grant. The client authenticates with a
  // federated credential (a token this service issued to the trusted managed identity for api://AzureADTokenExchange);
  // the issued token is delegated and carries the signed-in user's oid and the requested application's scope.
  const assertionKeys = createLocalJWKSet(trust.jwks);
  const delegated = delegatedTrusts.map(item => ({ ...item, keys: createLocalJWKSet(item.jwks) }));
  const tokenError = (res, status, error, description) => reply(res, status, { error, error_description: description });
  async function tokenEndpoint(req, res) {
    let pathname = '';
    try { pathname = new URL(req.url ?? '', 'https://localhost').pathname; } catch { /* Not a URL: answered as an unknown endpoint below. */ }
    const match = /^\/([a-f0-9-]{36})\/oauth2\/v2\.0\/token$/i.exec(pathname);
    if (req.method !== 'POST' || !match || lower(match[1]) !== lower(tenantId)) return tokenError(res, 404, 'not_found', 'Unknown token endpoint');
    const chunks = []; let size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > 65536) return tokenError(res, 413, 'invalid_request', 'Request too large'); chunks.push(chunk); }
    const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    if (form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer' || form.get('requested_token_use') !== 'on_behalf_of') {
      return tokenError(res, 400, 'unsupported_grant_type', 'Only the on-behalf-of jwt-bearer grant is supported');
    }
    const clientId = lower(form.get('client_id'));
    if (form.get('client_assertion_type') !== 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer') return tokenError(res, 400, 'invalid_client', 'A client assertion is required');
    let client;
    try { ({ payload: client } = await jwtVerify(form.get('client_assertion') ?? '', assertionKeys, { issuer, audience: 'api://AzureADTokenExchange', algorithms: ['RS256'] })); }
    catch { return tokenError(res, 401, 'invalid_client', 'AADSTS700211: The client assertion is not valid'); }
    if (!federatedCredentials.some(item => lower(item.clientId) === clientId && lower(item.principalId) === lower(client.oid))) {
      return tokenError(res, 401, 'invalid_client', 'AADSTS70021: No matching federated identity record found for presented assertion');
    }
    let user;
    for (const item of delegated) {
      try { ({ payload: user } = await jwtVerify(form.get('assertion') ?? '', item.keys, { issuer: item.issuer, audience: [clientId, `api://${clientId}`], algorithms: ['RS256'] })); break; }
      catch { user = null; }
    }
    if (!user || typeof user.scp !== 'string' || !uuid.test(user.oid ?? '')) return tokenError(res, 400, 'invalid_grant', 'AADSTS50013: Assertion failed signature validation or is not a delegated user token');
    const scope = /^(?:api:\/\/)?([a-f0-9-]{36})\/\.default$/i.exec(form.get('scope') ?? '');
    if (!scope || !appAudiences.has(`api://${lower(scope[1])}`)) return tokenError(res, 400, 'invalid_scope', 'AADSTS70011: The provided scope is not valid');
    const now = Math.floor(Date.now() / 1000), expiry = Math.min(now + tokenLifetimeSeconds, Number(user.exp) || now + tokenLifetimeSeconds);
    const token = await new SignJWT({ iss: applicationIssuer ?? issuer, aud: lower(scope[1]), tid: tenantId, oid: lower(user.oid), scp: user.scp,
      azp: clientId, appid: clientId, ver: '2.0', idtyp: 'user', iat: now, nbf: now, exp: expiry }).setProtectedHeader({ alg: 'RS256', kid, typ: 'JWT' }).sign(privateKey);
    reply(res, 200, { access_token: token, token_type: 'Bearer', expires_in: expiry - now, scope: `api://${lower(scope[1])}/.default` });
  }

  // Platform-side issuance for a resource's system-assigned identity when the platform itself makes the call
  // (API Management's authentication-managed-identity and backend credentials). Never exposed to workloads.
  async function issueSystemAssigned(resourceId, audience) {
    assert.ok(!disposed, 'Managed identity service is disposed');
    if (!allowedAudiences.has(audience)) throw new Error(`Audience ${audience} is not supported`);
    const resource = store.resources.get(lower(resourceId));
    const type = String(resource?.identity?.type ?? '').toLowerCase();
    const principalId = resource?.identity?.principalId;
    if (!type.includes('systemassigned') || !uuid.test(principalId ?? '')) throw new Error('The resource has no system-assigned identity');
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ iss: issuer, aud: appAudiences.get(audience) ?? audience, tid: tenantId, oid: principalId, idtyp: 'app', xms_mirid: resource.id, iat: now, nbf: now,
      exp: now + tokenLifetimeSeconds }).setProtectedHeader({ alg: 'RS256', kid, typ: 'JWT' }).sign(privateKey);
  }

  // Instance metadata issuance for a VM or scale set. The platform resolves the calling VM; the workload
  // never names it. Returns the IMDS response body, or an IMDS-shaped error with its status.
  const computeTypes = new Set(['microsoft.compute/virtualmachines', 'microsoft.compute/virtualmachinescalesets']);
  async function issueComputeToken(resourceId, params) {
    const fail = (status, error, description) => ({ status, body: { error, error_description: description } });
    if (disposed) return fail(500, 'unknown_error', 'The identity service is unavailable');
    const resource = store.resources.get(lower(resourceId));
    const subscription = /^\/subscriptions\/([^/]+)\//i.exec(resource?.id ?? '')?.[1];
    if (!resource || !computeTypes.has(lower(resource.type)) || !subscriptions.has(lower(subscription))) return fail(400, 'invalid_request', 'Identity not found');
    const audience = params.get('resource');
    if (!audience) return fail(400, 'invalid_request', 'Required audience parameter not specified');
    if (!allowedAudiences.has(audience)) return fail(400, 'invalid_resource', `AADSTS500011: The resource principal named ${audience} was not found in the tenant.`);
    const identity = identityFor(resource, params);
    if (!identity) return fail(400, 'invalid_request', 'Identity not found');
    const now = Math.floor(Date.now() / 1000), expiry = now + tokenLifetimeSeconds;
    const token = await new SignJWT({ iss: appAudiences.has(audience) && applicationIssuer ? applicationIssuer : issuer, aud: appAudiences.get(audience) ?? audience,
      tid: tenantId, oid: identity.principalId, appid: identity.clientId, idtyp: 'app', xms_mirid: identity.resourceId ?? resource.id, iat: now, nbf: now, exp: expiry })
      .setProtectedHeader({ alg: 'RS256', kid, typ: 'JWT' }).sign(privateKey);
    return { status: 200, body: { access_token: token, client_id: identity.clientId, expires_in: String(tokenLifetimeSeconds), expires_on: String(expiry),
      ext_expires_in: String(tokenLifetimeSeconds), not_before: String(now), resource: audience, token_type: 'Bearer' } };
  }

  return { trust: structuredClone(trust), bind, issueSystemAssigned, issueComputeToken,
    tokenEndpointHandler: () => (req, res) => { tokenEndpoint(req, res).catch(() => { if (!res.headersSent) tokenError(res, 500, 'server_error', 'Token issuance failed'); }); },
    dispose() { disposed = true; for (const binding of bindings.values()) binding.revoke(); clientIds.clear(); } };
}
