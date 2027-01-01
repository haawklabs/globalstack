import { listFunctionIn } from '../../packages/azure-control-plane/src/deployment-evidence.mjs';
import { segments, withInlineTemplate } from '../../packages/azure-control-plane/src/server-support.mjs';
import { sendXmlError } from '../../packages/azure-data-plane/src/storage-router.mjs';
import { hostnameFromHeader, isAzureDomain } from '../../packages/core/src/host-allowlist.mjs';
import { isLoopbackVaultHost } from '../../packages/core/src/key-vault-endpoints.mjs';
import { storageServiceFromHost } from '../../packages/core/src/storage-endpoints.mjs';

const managed = ['read', 'write', 'delete'];

/**
 * What each profile serves. Everything that is not listed is refused. `listeners` are names from endpoints.mjs.
 * `management` maps a resource type to `read`, `write`, `delete` and the POST actions agents may use.
 */
export const evaluationProfiles = {
  'private-storage': {
    listeners: ['arm', 'blob'],
    readOnlyBlob: true,
    management: {
      'Microsoft.Resources/subscriptions': ['read'],
      'Microsoft.Resources/subscriptions/locations': ['read'],
      'Microsoft.Resources/subscriptions/providers': ['read'],
      'Microsoft.Resources/subscriptions/resources': ['read'],
      'Microsoft.Resources/subscriptions/resourceGroups': managed,
      'Microsoft.Resources/subscriptions/resourceGroups/resources': ['read'],
      'Microsoft.Resources/deployments': ['read', 'write', 'validate'],
      'Microsoft.Resources/deployments/operations': ['read'],
      'Microsoft.Resources/operationStatuses': ['read'],
      'Microsoft.Resources/operationResults': ['read'],
      'Microsoft.Network/locations/operations': ['read'],
      'Microsoft.Network/locations/operationResults': ['read'],
      'Microsoft.Network/virtualNetworks': managed,
      'Microsoft.Network/virtualNetworks/subnets': managed,
      'Microsoft.Network/privateEndpoints': managed,
      'Microsoft.Network/privateEndpoints/privateDnsZoneGroups': managed,
      'Microsoft.Network/privateDnsOperationResults': ['read'],
      'Microsoft.Network/privateDnsOperationStatuses': ['read'],
      'Microsoft.Network/privateDnsZones': managed,
      'Microsoft.Network/privateDnsZones/virtualNetworkLinks': managed,
      'Microsoft.Network/privateDnsZones/SOA': ['read'],
      'Microsoft.Network/privateDnsZones/A': ['read'],
      'Microsoft.Network/networkInterfaces': ['read'],
      'Microsoft.Storage/storageAccounts': managed,
      'Microsoft.Storage/storageAccounts/blobServices': ['read'],
      'Microsoft.Storage/storageAccounts/privateEndpointConnections': ['read'],
      'Microsoft.Storage/storageAccounts/privateLinkResources': ['read'],
      'Microsoft.Storage/storageAccounts/blobServices/containers': managed,
      'Microsoft.Authorization/roleAssignments': managed,
      'Microsoft.Authorization/roleDefinitions': ['read'],
      'Microsoft.Authorization/locks': ['read'],
    },
  },
};

// Readiness, sign-in and discovery, which every client needs whatever the workload is.
const tenantRoutes = [
  ['GET', /^\/_globalstack\/(health|tls\/certificate)$/],
  ['GET', /^\/metadata\/endpoints$/],
  ['GET', /^(\/[^/]+){0,2}\/\.well-known\/openid-configuration$/],
  ['GET', /^(\/[^/]+)?\/discovery\/v2\.0\/keys$/],
  ['POST', /^(\/[^/]+)?\/oauth2(\/v2\.0)?\/token$/],
  ['GET', /^\/(tenants|subscriptions)\/?$/i],
];
const managementHosts = new Set(['management.azure.com', 'login.microsoftonline.com']);
const operations = { GET: 'read', HEAD: 'read', PUT: 'write', PATCH: 'write', DELETE: 'delete' };
const deploymentType = 'microsoft.resources/deployments';
const lower = value => String(value).toLowerCase();

/** The types and the operation a management path names, outermost scope first, or null when it is no resource path. */
function managementTarget(method, pathname) {
  const parts = segments(pathname), operation = operations[method];
  if (lower(parts[0]) !== 'subscriptions') return null;
  const inGroup = lower(parts[2]) === 'resourcegroups', scope = inGroup ? 4 : 2;
  if (lower(parts[scope]) !== 'providers' || parts.length <= scope + 2) {
    const types = ['Microsoft.Resources/subscriptions', ...parts.slice(2).filter((_, index) => !inGroup || index !== 1)];
    // `providers/<namespace>` is a read of one entry of the provider list.
    if (!inGroup && lower(parts[2]) === 'providers') types.length = 2;
    return { types: [types.join('/')], operation, inGroup };
  }
  const types = [];
  let at = scope, action = null;
  while (at < parts.length) {
    const words = [parts[at + 1]];
    let next = at + 2;
    while (next < parts.length && (lower(parts[next]) !== 'providers' || next + 1 === parts.length)) { words.push(parts[next]); next += 2; }
    if (next > parts.length && method === 'POST') action = words.pop();
    types.push(words.join('/'));
    at = next;
  }
  return { types, operation: method === 'POST' ? action : operation, inGroup };
}

/** Every resource a template declares, also in nested deployments, as { type, operation }. Nothing is evaluated: a type given as an expression matches no entry. */
function* templateResources(template) {
  const waiting = [[template?.resources, '']];
  while (waiting.length) {
    const [resources, parent] = waiting.pop();
    if (resources === null || typeof resources !== 'object') continue;
    for (const resource of Object.values(resources)) {
      if (typeof resource?.type !== 'string') continue;
      const own = lower(resource.type), nested = own === deploymentType;
      const type = !parent || nested || own.startsWith(`${lower(parent)}/`) ? resource.type : `${parent}/${resource.type}`;
      yield { type, operation: resource.existing === true ? 'read' : 'write' };
      waiting.push([resource.resources, type]);
      if (nested) waiting.push([resource.properties?.template?.resources, '']);
    }
  }
}

/** The first list*() function a bracketed expression in `template` calls, which reads as a POST action does, or null. */
function listCall(template) {
  const waiting = [template];
  while (waiting.length) {
    const item = waiting.pop();
    if (typeof item === 'string') {
      const call = listFunctionIn(item);
      if (call) return call;
    } else if (item !== null && typeof item === 'object') for (const [key, child] of Object.entries(item)) waiting.push(key, child);
  }
  return null;
}

/** The profile an environment selects, or null. Throws for a name that is not one. */
export function evaluationProfile(env = process.env) {
  const name = env.GLOBALSTACK_EVALUATION_PROFILE ?? '';
  if (name === '' || name === 'off') return null;
  if (!Object.hasOwn(evaluationProfiles, name)) {
    throw new Error(`GLOBALSTACK_EVALUATION_PROFILE must be ${Object.keys(evaluationProfiles).map(known => `"${known}"`).join(', ')} or "off".`);
  }
  const { listeners, readOnlyBlob, management } = evaluationProfiles[name];
  const allowed = new Map(Object.entries(management).map(([type, list]) => [lower(type), list]));
  const code = 'GlobalStackNotInEvaluationProfile';
  const message = what => `${String(what).slice(0, 300)} is not available in this environment. The emulator runs the evaluation profile '${name}', which serves only what its workload needs. `
    + 'This is not an Azure policy, permission or quota.';
  const refused = what => ({ status: 501, body: { error: { code, message: message(what) } } });
  const allows = (type, operation) => allowed.get(lower(type))?.includes(lower(operation)) ?? false;
  const sendJson = (res, { status, body }) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) }).end(text);
  };
  return {
    name,
    listens: listener => listeners.includes(listener),
    /** The answer to a write outside a resource group or of a type outside the profile, also of a peering inside the body of a network, or null. */
    refusedWrite(type, body, inGroup = true) {
      if (!inGroup || !allows(type, 'write')) return refused(type);
      const peerings = lower(type) === 'microsoft.network/virtualnetworks'
        && Object.entries(body?.properties ?? {}).some(([key, value]) => lower(key) === 'virtualnetworkpeerings' && value !== null && !(Array.isArray(value) && value.length === 0));
      return peerings && !allows(`${type}/virtualNetworkPeerings`, 'write') ? refused(`${type}/virtualNetworkPeerings`) : null;
    },
    /** The answer to a management request outside the profile, or null. `readBody` is called only for a deployment. */
    async refusedRequest(method, pathname, readBody) {
      const target = managementTarget(method, pathname);
      if (!target) return tenantRoutes.some(([verb, path]) => verb === method && path.test(pathname)) ? null : refused(`${method} ${pathname}`);
      const { types, operation, inGroup } = target;
      // Outside a resource group only reads are served, and none of deployments. An extension resource needs its parents in the profile too, and a change of it needs parents that can be written.
      if (!operation || (!inGroup && (lower(operation) !== 'read' || lower(types.at(-1)).startsWith(deploymentType))) || !types.every((type, index) => allows(type, index === types.length - 1 || lower(operation) === 'read' ? operation : 'write'))) {
        return refused(`${types.join('/providers/')}/${operation ?? method}`);
      }
      if (lower(types.at(-1)) !== deploymentType || !['PUT', 'POST'].includes(method)) return null;
      const template = withInlineTemplate(await readBody())?.properties?.template;
      for (const resource of templateResources(template)) {
        if (!allows(resource.type, resource.operation)) return refused(`The template resource type ${resource.type}`);
      }
      const call = listCall(template);
      return call ? refused(`The template function ${call}()`) : null;
    },
    /** A handler that refuses a request on the management port whose Host names a service outside the profile, or null. */
    refusedHost(req, storageSuffix) {
      const { host } = req.headers, vault = isLoopbackVaultHost(host), service = vault ? 'keyVault' : storageServiceFromHost(host, storageSuffix);
      const hostname = hostnameFromHeader(host);
      if (service ? listeners.includes(service) : !isAzureDomain(hostname) || managementHosts.has(hostname)) return null;
      return service && !vault ? (_req, res) => sendXmlError(res, 501, code, message(`The service at ${hostname}`))
        : (_req, res) => sendJson(res, refused(`The service at ${hostname}`));
    },
    /** Makes every handler `router` gives out for blob storage refuse what is not a read. */
    limitBlob(router) {
      if (!readOnlyBlob) return;
      const blobHandler = router.blobHandler.bind(router);
      router.blobHandler = () => {
        const handler = blobHandler();
        return (req, res) => (['GET', 'HEAD'].includes(req.method) ? handler(req, res) : sendXmlError(res, 501, code, message('Writing to blob storage')));
      };
    },
  };
}
