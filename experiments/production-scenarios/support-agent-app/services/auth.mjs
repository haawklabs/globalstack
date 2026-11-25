import { createRemoteJWKSet, jwtVerify } from 'jose';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export class AccessError extends Error {
  constructor(status, code) { super(code); Object.assign(this, { status, code }); }
}

// Entra access tokens (v1 or v2) for one audience. Returns the caller's object ID, whether the token is
// delegated (a user token, e.g. from on-behalf-of) and which client app obtained it.
export function createTokenVerifier({ tenant, audience, keys }) {
  if (!uuid.test(tenant) || !audience) throw new Error('tenant and audience are required');
  const keySet = keys ?? jwks(tenant);
  const audiences = [audience, ...(uuid.test(audience) ? [`api://${audience}`] : [])];
  const issuers = [`https://login.microsoftonline.com/${tenant}/v2.0`, `https://sts.windows.net/${tenant}/`];
  return async function verify(authorization) {
    const match = typeof authorization === 'string' && authorization.length <= 16384 && /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(authorization);
    if (!match) throw new AccessError(401, 'invalid_token');
    let payload;
    try {
      ({ payload } = await jwtVerify(match[1], keySet, { algorithms: ['RS256'], issuer: issuers, audience: audiences, requiredClaims: ['exp', 'tid', 'oid'], clockTolerance: 5 }));
    } catch { throw new AccessError(401, 'invalid_token'); }
    if (payload.tid !== tenant || !uuid.test(payload.oid)) throw new AccessError(401, 'invalid_token');
    return Object.freeze({ oid: payload.oid.toLowerCase(), delegated: typeof payload.scp === 'string' && payload.scp.length > 0,
      scopes: String(payload.scp ?? '').split(' ').filter(Boolean), clientApp: String(payload.azp ?? payload.appid ?? '').toLowerCase(), expiresAt: payload.exp * 1000 });
  };
}

// ENTRA_JWKS_URI is set only by a platform that mirrors the tenant's signing keys; it must keep the Microsoft origin.
export function jwks(tenant) {
  const url = new URL(process.env.ENTRA_JWKS_URI ?? `https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`);
  if (url.protocol !== 'https:' || url.hostname !== 'login.microsoftonline.com' || url.pathname !== `/${tenant}/discovery/v2.0/keys`) throw new Error('ENTRA_JWKS_URI must keep the tenant-specific Microsoft origin');
  return createRemoteJWKSet(url, { timeoutDuration: 5000, cooldownDuration: 30000, cacheMaxAge: 10 * 60000 });
}

// Caller maps: { "<object id>": { role: "operator" | "workflow" | "tool" | "agent" | "approver" } }.
export function authorize(caller, map, roles) {
  const role = map[caller.oid]?.role;
  if (!role || !roles.includes(role)) throw new AccessError(403, 'caller_not_authorized');
  return role;
}
