import { createPrivateKey, createPublicKey, KeyObject } from 'node:crypto';

/**
 * Turns in-memory data-plane contents into plain JSON values and back.
 * Maps, binary data, big integers, dates and asymmetric keys are written as tagged objects; anything else
 * that is not plain data is refused, so a new kind of value cannot be dropped silently.
 */
export function encodeContents(value, path = '$') {
  if (value === null || ['string', 'boolean'].includes(typeof value)) return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : { $number: String(value) };
  if (value === undefined) return { $undefined: true };
  if (typeof value === 'bigint') return { $bigint: value.toString() };
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString('base64') };
  if (value instanceof Date) return { $date: value.toISOString() };
  if (value instanceof Map) return { $map: [...value].map(([key, item], index) => [encodeContents(key, `${path}.key${index}`), encodeContents(item, `${path}.${String(key)}`)]) };
  if (value instanceof Set) return { $set: [...value].map((item, index) => encodeContents(item, `${path}[${index}]`)) };
  if (value instanceof KeyObject) {
    if (value.type === 'secret') return { $key: { type: 'secret', data: value.export().toString('base64') } };
    return { $key: { type: value.type, pem: value.export({ type: value.type === 'private' ? 'pkcs8' : 'spki', format: 'pem' }) } };
  }
  if (Array.isArray(value)) return value.map((item, index) => encodeContents(item, `${path}[${index}]`));
  if (typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    if (Object.keys(value).some(key => key.startsWith('$') || key === '__proto__')) return { $object: encodeContents(Object.entries(value), path) };
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) result[key] = encodeContents(item, `${path}.${key}`);
    }
    return result;
  }
  throw new Error(`Cannot save ${path}: unsupported value of type ${value?.constructor?.name ?? typeof value}.`);
}

export function decodeContents(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(decodeContents);
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0].startsWith('$')) {
    const [tag] = keys, data = value[tag];
    if (tag === '$number') return Number(data);
    if (tag === '$undefined') return undefined;
    if (tag === '$bigint') return BigInt(data);
    if (tag === '$bytes') return Buffer.from(data, 'base64');
    if (tag === '$date') return new Date(data);
    if (tag === '$object') return Object.fromEntries(decodeContents(data));
    if (tag === '$map') return new Map(data.map(([key, item]) => [decodeContents(key), decodeContents(item)]));
    if (tag === '$set') return new Set(data.map(decodeContents));
    if (tag === '$key') {
      return data.type === 'private' ? createPrivateKey(data.pem) : data.type === 'public' ? createPublicKey(data.pem)
        : (() => { throw new Error('Saved symmetric keys are not supported.'); })();
    }
    throw new Error(`Unknown tag ${tag} in saved contents.`);
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decodeContents(item)]));
}
