import { createHash, randomBytes, randomUUID } from 'node:crypto';

/** The wall clock. */
export const systemClock = Object.freeze({ now: () => Date.now() });

/** A clock that only moves when advance is called. */
export function fixedClock(startMs = 0) {
  let current = Number(startMs);
  return Object.freeze({ now: () => current, advance: (ms = 0) => { current += Number(ms); return current; } });
}

/** Operating system randomness. */
export const systemRandom = Object.freeze({ uuid: () => randomUUID(), bytes: size => randomBytes(size) });

/** A repeatable source: the same seed gives the same values in the same order. Not for secrets. */
export function seededRandom(seed) {
  let counter = 0;
  const bytes = size => {
    const chunks = [];
    for (let length = 0; length < size; length += 32) chunks.push(createHash('sha256').update(`${seed}:${counter++}`).digest());
    return Buffer.concat(chunks).subarray(0, size);
  };
  const uuid = () => {
    const raw = bytes(16);
    raw[6] = (raw[6] & 0x0f) | 0x40;
    raw[8] = (raw[8] & 0x3f) | 0x80;
    const hex = raw.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
  return Object.freeze({ uuid, bytes });
}
