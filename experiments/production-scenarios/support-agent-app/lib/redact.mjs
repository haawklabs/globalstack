// Log hygiene: tokens, keys and authorization values never reach logs or responses.
const jwt = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
const secretKeys = /^(authorization|api-key|x-api-key|access_token|client_assertion|assertion|token|partnerkey|secret|password|connectionstring)$/i;

export function redact(value) {
  if (typeof value === 'string') return value.replace(jwt, '<token>').replace(/(SharedAccessKey|AccountKey|InstrumentationKey)=[^;"\s]+/gi, '$1=<redacted>');
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, secretKeys.test(key) ? '<redacted>' : redact(item)]));
  return value;
}

export const log = (event, fields = {}) => console.log(JSON.stringify(redact({ at: new Date().toISOString(), event, ...fields })));

// SQL Entra users for managed identities are created by SID, so the server needs no directory read access.
// The SID is the client ID's GUID bytes (mixed-endian) as hex.
export function sidFromClientId(clientId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientId)) throw new Error('invalid client id');
  const hex = clientId.replace(/-/g, '');
  const swap = part => part.match(/../g).reverse().join('');
  return `0x${(swap(hex.slice(0, 8)) + swap(hex.slice(8, 12)) + swap(hex.slice(12, 16)) + hex.slice(16)).toUpperCase()}`;
}
