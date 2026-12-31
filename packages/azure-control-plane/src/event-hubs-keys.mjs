import { listKeysResultForResourceId } from '../../core/src/resource-store.mjs';
import { withoutTrailing } from '../../core/src/trim-run.mjs';

export function eventHubsListKeysResponse({ store, method, pathname }) {
  const match = withoutTrailing(pathname, '/').match(
    /^(\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.EventHub\/namespaces\/([^/]+))(\/eventhubs\/[^/]+)?\/authorizationRules\/([^/]+)\/listKeys$/i);
  if (!match || method !== 'POST') return null;
  const [, namespaceId, , hub, rule] = match;
  if (hub) {
    const stored = store.resources.get(`${namespaceId}${hub}/authorizationRules/${rule}`.toLowerCase());
    return stored ? { status: 200, body: listKeysResultForResourceId(stored.id) }
      : { status: 404, body: { error: { code: 'ResourceNotFound', message: 'Event hub authorization rule not found.' } } };
  }
  const namespace = store.resources.get(namespaceId.toLowerCase());
  // Older namespaces had an implicit root rule.
  const implicitRoot = rule === 'RootManageSharedAccessKey' && !namespace?.globalstack?.rootRuleDeleted;
  const known = implicitRoot || store.resources.has(`${namespaceId}/authorizationRules/${rule}`.toLowerCase());
  if (!namespace || !known) {
    return { status: 404, body: { error: { code: 'ResourceNotFound', message: `The Resource 'Microsoft.EventHub/namespaces/${match[2]}${namespace ? `/authorizationRules/${rule}` : ''}' was not found.` } } };
  }
  return { status: 200, body: listKeysResultForResourceId(`${namespace.id}/authorizationRules/${rule}`) };
}
