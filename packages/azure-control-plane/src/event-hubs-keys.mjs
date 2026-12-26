import { createHash } from 'node:crypto';
import { withoutTrailing } from '../../core/src/trim-run.mjs';

const key = (namespaceId, rule, slot) => createHash('sha256').update(`${namespaceId.toLowerCase()}|${rule}|${slot}`).digest('base64');

/**
 * Answers `listKeys` for an Event Hubs namespace authorization rule, or returns null for any other request.
 * Every namespace has the RootManageSharedAccessKey rule. Keys derive from the namespace ID, so they are stable.
 */
export function eventHubsListKeysResponse({ store, method, pathname }) {
  const match = withoutTrailing(pathname, '/').match(
    /^(\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.EventHub\/namespaces\/([^/]+))\/authorizationRules\/([^/]+)\/listKeys$/i);
  if (!match || method !== 'POST') return null;
  const [, namespaceId, , rule] = match;
  const namespace = store.resources.get(namespaceId.toLowerCase());
  const known = rule === 'RootManageSharedAccessKey' || store.resources.has(`${namespaceId}/authorizationRules/${rule}`.toLowerCase());
  if (!namespace || !known) {
    return { status: 404, body: { error: { code: 'ResourceNotFound', message: `The Resource 'Microsoft.EventHub/namespaces/${match[2]}${namespace ? `/authorizationRules/${rule}` : ''}' was not found.` } } };
  }
  const endpoint = `sb://${namespace.name}.servicebus.windows.net/`;
  const primaryKey = key(namespace.id, rule, 'primary'), secondaryKey = key(namespace.id, rule, 'secondary');
  return { status: 200, body: { keyName: rule, primaryKey, secondaryKey,
    primaryConnectionString: `Endpoint=${endpoint};SharedAccessKeyName=${rule};SharedAccessKey=${primaryKey}`,
    secondaryConnectionString: `Endpoint=${endpoint};SharedAccessKeyName=${rule};SharedAccessKey=${secondaryKey}` } };
}
