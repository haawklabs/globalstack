import { createPublicKey, verify } from 'node:crypto';

const decode = part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

// RS256 access-token check without dependencies. keys: async () => JWKS { keys: [...] }.
// Accepts the v1 (sts.windows.net) and v2 issuers that Entra uses for managed-identity tokens.
export function createTokenCheck({ tenantId, audiences, allowedOids, keys, extraIssuers = [], now = () => Date.now() }) {
  const issuers = new Set([`https://sts.windows.net/${tenantId}/`, `https://login.microsoftonline.com/${tenantId}/v2.0`, ...extraIssuers]);
  const allowed = new Set((allowedOids ?? []).map(value => value.toLowerCase()));
  return async function check(authorization) {
    const match = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(authorization ?? ''));
    if (!match) return { ok: false, reason: 'missing-token' };
    let header, claims;
    try { header = decode(match[1]); claims = decode(match[2]); } catch { return { ok: false, reason: 'malformed-token' }; }
    if (header.alg !== 'RS256') return { ok: false, reason: 'algorithm' };
    const jwk = (await keys()).keys?.find(key => key.kid === header.kid);
    if (!jwk) return { ok: false, reason: 'unknown-key' };
    const signed = verify('RSA-SHA256', Buffer.from(`${match[1]}.${match[2]}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(match[3], 'base64url'));
    if (!signed) return { ok: false, reason: 'signature' };
    const seconds = now() / 1000;
    if (typeof claims.exp !== 'number' || claims.exp < seconds - 5 || (typeof claims.nbf === 'number' && claims.nbf > seconds + 5)) return { ok: false, reason: 'expired' };
    if (!issuers.has(claims.iss)) return { ok: false, reason: 'issuer' };
    if (!audiences.includes(claims.aud)) return { ok: false, reason: 'audience' };
    if (allowed.size && !allowed.has(String(claims.oid ?? '').toLowerCase())) return { ok: false, reason: 'caller', status: 403 };
    return { ok: true, oid: claims.oid, audience: claims.aud };
  };
}

export function cachedJwks(uri, { fetchImpl = fetch, maxAgeMs = 600000 } = {}) {
  let cached, at = 0;
  return async () => {
    if (!cached || Date.now() - at > maxAgeMs) {
      const response = await fetchImpl(uri);
      if (!response.ok) throw new Error(`JWKS ${response.status}`);
      cached = await response.json(); at = Date.now();
    }
    return cached;
  };
}
