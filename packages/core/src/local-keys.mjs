import { createHash, createHmac } from 'node:crypto';

let secret = null;

/** Makes the account keys of this process depend on a secret, so that nobody can compute them from a resource ID. */
export function protectLocalKeys(value) { secret = value; }

/** The hash that local keys, publishing passwords and cluster tokens are derived with. */
export const keyHash = (algorithm = 'sha256') => (secret ? createHmac(algorithm, secret) : createHash(algorithm));
