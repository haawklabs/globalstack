import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

let secret = null;

/** Makes the account keys of this process depend on a secret, so that nobody can compute them from a resource ID. */
export function protectLocalKeys(value) { secret = value; }

/** The hash that local keys, publishing passwords and cluster tokens are derived with. */
export const keyHash = (algorithm = 'sha256') => (secret ? createHmac(algorithm, secret) : createHash(algorithm));

const digest = value => createHash('sha256').update(String(value)).digest();

/** Tests secrets against the one that a caller presented, which is hashed once. The time it takes does not tell how much of it was right. */
export function secretMatcher(presented) {
  const given = presented && digest(presented);
  return secret => Boolean(given) && Boolean(secret) && timingSafeEqual(given, digest(secret));
}

export const isSecret = (presented, secret) => secretMatcher(presented)(secret);
