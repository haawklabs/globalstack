import assert from 'node:assert/strict';
import { SignJWT } from 'jose';

// Renew the same synthetic operator identity. This does not extend a token's
// lifetime, change its permissions, or represent a real Entra sign-in.
export function createPilotTokenProvider({ claims, privateKey, kid, now = Date.now, lifetimeSeconds = 600 }) {
  assert.ok(Number.isInteger(lifetimeSeconds) && lifetimeSeconds >= 60 && lifetimeSeconds <= 600);
  assert.ok(claims && !['exp', 'iat', 'nbf'].some(key => key in claims));
  let token, expiresAt = 0, pending;
  return async () => {
    const seconds = Math.floor(now() / 1000);
    if (token && seconds < expiresAt - 30) return token;
    if (!pending) pending = (async () => {
      const next = await new SignJWT({ ...claims, iat: seconds, nbf: seconds - 1, exp: seconds + lifetimeSeconds })
        .setProtectedHeader({ alg: 'RS256', kid }).sign(privateKey);
      token = next; expiresAt = seconds + lifetimeSeconds; return token;
    })().finally(() => { pending = undefined; });
    return pending;
  };
}
