import { createHash } from 'node:crypto';

const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
export const eventReceiptHash = event => createHash('sha256').update(JSON.stringify(canonical(event))).digest('hex');
export const eventSourceHash = parsed => createHash('sha256').update(JSON.stringify([parsed.blobName, parsed.etag])).digest('hex');

