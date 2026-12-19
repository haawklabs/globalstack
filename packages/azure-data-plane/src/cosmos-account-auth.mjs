import { createHmac, timingSafeEqual } from 'node:crypto';
import { listKeysResultForResourceId } from '../../core/src/resource-store.mjs';

// Local keys reproduce the ARM listKeys contract. They are deterministic test values.
// https://learn.microsoft.com/rest/api/cosmos-db/access-control-on-cosmosdb-resources
export function accountAccess(req, account, parts) {
  let header;
  try { header = decodeURIComponent(req.headers.authorization ?? ''); } catch { return null; }
  const match = /^type=master&ver=1\.0&sig=([a-zA-Z0-9+/]{43}=)$/.exec(header);
  const date = req.headers['x-ms-date'] ?? req.headers.date;
  if (!match || !date || !account?.id || account.properties?.disableLocalAuth === true) return null;
  const time = Date.parse(date);
  if (!Number.isFinite(time) || Math.abs(Date.now() - time) > 900000) return null;
  if (!parts.length || parts.some(part => !part || /[\r\n/]/.test(part))) return null;
  const feed = parts.length % 2 === 1;
  const type = parts.at(feed ? -1 : -2);
  const link = (feed ? parts.slice(0, -1) : parts).join('/');
  const text = [req.method.toLowerCase(), type.toLowerCase(), link, date.toLowerCase(), '', ''].join('\n');
  const keys = listKeysResultForResourceId(account.id);
  if (!keys?.primaryMasterKey) return null;
  for (const [slot, key] of Object.entries(keys)) {
    const expected = createHmac('sha256', Buffer.from(key, 'base64')).update(text).digest('base64');
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(match[1]))) return slot.includes('Readonly') ? 'read' : 'write';
  }
  return null;
}
