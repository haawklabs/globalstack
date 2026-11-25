import assert from 'node:assert/strict';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export class AccessError extends Error {
  constructor(status, code) { super(code); Object.assign(this, { status, code }); }
}

// Validates Entra v2 access tokens for the API and maps the caller's object ID onto a corpus
// tenant and ACL groups from operator configuration. Unmapped callers are denied.
// principals: { "<oid>": { tenant: "tenant-alpha", groups: ["alpha-analysts"], admin?: true } }
export function createTokenVerifier({ tenant, audience, principals, keys }) {
  assert.match(tenant, uuid); assert.ok(typeof audience === 'string' && audience.length > 0);
  assert.ok(principals && typeof principals === 'object');
  const issuer = `https://login.microsoftonline.com/${tenant}/v2.0`;
  const keySet = keys ?? createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`),
    { timeoutDuration: 5000, cooldownDuration: 30000, cacheMaxAge: 10 * 60000 });
  const audiences = [audience, ...(uuid.test(audience) ? [`api://${audience}`] : [])];
  return async function verify(authorization) {
    const match = typeof authorization === 'string' && authorization.length <= 16384
      && /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(authorization);
    if (!match) throw new AccessError(401, 'invalid_token');
    let payload;
    try {
      ({ payload } = await jwtVerify(match[1], keySet, { algorithms: ['RS256'], issuer, audience: audiences,
        requiredClaims: ['exp', 'iat', 'tid', 'oid'], clockTolerance: 5 }));
    } catch { throw new AccessError(401, 'invalid_token'); }
    if (payload.tid !== tenant || !uuid.test(payload.oid)) throw new AccessError(401, 'invalid_token');
    const mapped = principals[payload.oid.toLowerCase()];
    if (!mapped) throw new AccessError(403, 'principal_not_authorized');
    return Object.freeze({ subject: payload.oid.toLowerCase(), tenant: mapped.tenant, groups: Object.freeze([...mapped.groups]),
      admin: mapped.admin === true, expiresAt: payload.exp * 1000 });
  };
}
