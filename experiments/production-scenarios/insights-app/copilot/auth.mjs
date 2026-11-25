import assert from 'node:assert/strict';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export const regionRoles = Object.freeze(['north', 'south', 'all']);
export class AccessError extends Error {
  constructor(status, code) { super(code); Object.assign(this, { status, code }); }
}

// Validates Entra v2 access tokens and maps the caller's object ID onto a region role from operator
// configuration (in place of app role assignments, which need directory privileges). Unmapped callers are denied.
// principals: { "<oid>": { region: "north" | "south" | "all", ops?: true } }
export function createTokenVerifier({ tenant, audience, principals, keys }) {
  assert.match(tenant, uuid); assert.ok(typeof audience === 'string' && audience.length > 0);
  assert.ok(principals && typeof principals === 'object');
  for (const [oid, entry] of Object.entries(principals)) {
    assert.match(oid, uuid); assert.ok(regionRoles.includes(entry?.region), `Invalid region role for ${oid}`);
  }
  const issuer = `https://login.microsoftonline.com/${tenant}/v2.0`;
  const keySet = keys ?? createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`),
    { timeoutDuration: 5000, cooldownDuration: 30000, cacheMaxAge: 10 * 60000 });
  const audiences = [audience, ...(uuid.test(audience) ? [`api://${audience}`] : [])];
  const mapped = Object.fromEntries(Object.entries(principals).map(([oid, entry]) => [oid.toLowerCase(), entry]));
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
    const entry = mapped[payload.oid.toLowerCase()];
    if (!entry) throw new AccessError(403, 'principal_not_authorized');
    return Object.freeze({ subject: payload.oid.toLowerCase(), region: entry.region, ops: entry.ops === true, expiresAt: payload.exp * 1000 });
  };
}
