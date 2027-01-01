import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

let secret = null;

/** Makes the account keys of this process depend on a secret, so that nobody can compute them from a resource ID. */
export function protectLocalKeys(value) { secret = value; }

/** The hash that local keys, publishing passwords and cluster tokens are derived with. */
export const keyHash = (algorithm = 'sha256') => (secret ? createHmac(algorithm, secret) : createHash(algorithm));

/** Tests secrets against the one that a caller presented. The time it takes can tell the length of a secret, but not how much of it was right. */
export function secretMatcher(presented) {
  const given = presented && Buffer.from(String(presented));
  return secret => {
    if (!given || !secret) return false;
    const expected = Buffer.from(String(secret));
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
}

export const isSecret = (presented, secret) => secretMatcher(presented)(secret);
