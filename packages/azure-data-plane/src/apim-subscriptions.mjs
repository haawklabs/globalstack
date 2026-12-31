import { withoutTrailing } from '../../core/src/trim-run.mjs';
import { keyHash } from '../../core/src/local-keys.mjs';

// Keys of an APIM subscription: the ones given on PUT, otherwise derived from the resource ID so the
// control plane's listSecrets and the gateway agree without sharing state.
export function apimSubscriptionKeys(resourceId, properties = {}) {
  const derive = slot => keyHash().update(`globalstack:apim-subscription:${slot}:${String(resourceId).toLowerCase()}`).digest('hex').slice(0, 32);
  return { primaryKey: properties.primaryKey || derive('primary'), secondaryKey: properties.secondaryKey || derive('secondary') };
}

// Scope forms: /apis (all APIs), /apis/{apiId}, /products/{productId}, optionally prefixed by the service ARM ID.
export function parseSubscriptionScope(scope) {
  const text = withoutTrailing(String(scope ?? ''), '/');
  const product = /\/products\/([^/]+)$/i.exec(text);
  if (product) return { kind: 'product', id: product[1].toLowerCase() };
  const api = /\/apis\/([^/]+)$/i.exec(text);
  if (api) return { kind: 'api', id: api[1].toLowerCase() };
  if (/\/apis$/i.test(text)) return { kind: 'all' };
  return { kind: 'unknown' };
}
