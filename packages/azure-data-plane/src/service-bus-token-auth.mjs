import { privateLinkPath } from './private-link-access.mjs';
import { createWorkloadClaimsVerifier } from './workload-token-auth.mjs';

export const serviceBusRoles = Object.freeze({
  sender: '69a216fc-b8fb-44d8-bc22-1f3c2cd27a39',
  receiver: '4f6d3b9b-027b-4f4c-9142-0e5a2a2247e0',
  // Azure Service Bus Data Owner holds Microsoft.ServiceBus/* data actions, so it covers send and receive.
  owner: '090c5cfd-751d-490a-894a-3ce6f1109419',
});
const lower = value => String(value ?? '').toLowerCase();

// Verify the current resource and role state on every operation. An earlier CBS
// success does not authorize a send after expiry, revocation or replacement.
export function createServiceBusTokenAuthorizer({ store, trusts, caller = null }) {
  const verify = createWorkloadClaimsVerifier({ trusts,
    audiences: ['https://servicebus.azure.net', 'https://servicebus.azure.net/'] });
  // With public network access disabled, only a caller with a Private Link path to the namespace is served.
  const reachable = namespace => lower(namespace.properties?.publicNetworkAccess) !== 'disabled'
    || privateLinkPath(store, { callerResourceId: caller, targetResourceId: namespace.id, groupId: 'namespace',
      hostname: `${lower(String(namespace.id).split('/').at(-1))}.servicebus.windows.net` }).private;
  return async ({ namespaceId, queueName, authorization, operation, generation }) => {
    const match = /^\/subscriptions\/([a-f0-9-]{36})\/resourceGroups\/[^/]+\/providers\/Microsoft.ServiceBus\/namespaces\/([a-z0-9-]+)$/i.exec(namespaceId ?? '');
    if (!match || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,259}$/.test(queueName ?? '')) return null;
    const namespace = store.resources.get(lower(namespaceId));
    const target = lower(`${namespaceId}/queues/${queueName}`), queue = store.resources.get(target);
    if (lower(namespace?.type) !== 'microsoft.servicebus/namespaces'
      || lower(queue?.type) !== 'microsoft.servicebus/namespaces/queues'
      || namespace.properties?.disableLocalAuth !== true
      || !reachable(namespace)
      || ![undefined, 'Active'].includes(queue.properties?.status)
      || generation && (namespace !== generation.namespace || queue !== generation.queue)) return null;
    const claims = await verify({ authorization, subscription: match[1] });
    if (!claims || claims.delegated
      || store.resources.get(lower(namespaceId)) !== namespace || store.resources.get(target) !== queue
      || namespace.properties?.disableLocalAuth !== true
      || !reachable(namespace)
      || ![undefined, 'Active'].includes(queue.properties?.status)) return null;
    const required = serviceBusRoles[operation === 'send' ? 'sender' : operation === 'receive' ? 'receiver' : ''];
    if (!required) return null;
    for (const assignment of store.resources.values()) {
      const p = assignment.properties ?? {}, scope = lower(p.scope);
      const role = /^\/subscriptions\/([^/]+)\/providers\/Microsoft.Authorization\/roleDefinitions\/([^/]+)$/i.exec(p.roleDefinitionId ?? '');
      if (lower(assignment.type) !== 'microsoft.authorization/roleassignments' || p.condition || p.conditionVersion
        || lower(p.principalId) !== claims.principal || lower(role?.[1]) !== lower(match[1])
        || ![required, serviceBusRoles.owner].includes(lower(role?.[2])) || !scope || !(target === scope || target.startsWith(scope + '/'))) continue;
      return { namespace, queue, principal: claims.principal };
    }
    return null;
  };
}
