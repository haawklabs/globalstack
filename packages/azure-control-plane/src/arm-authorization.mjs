import { isSecret } from '../../core/src/local-keys.mjs';
import { evaluateDelegationCondition, grants, rolePermissions } from './role-permissions.mjs';
import { assignmentsFor, heldOver, isUnconditional, selfAndAbove } from '../../core/src/group-inventory.mjs';
export { evaluateDelegationCondition };
import { normalizeProviderRoute, parseProviderRoute, segments, settledPath, startsExtension } from './server-support.mjs';
import { isVaultNameCheck } from './key-vault-management.mjs';
import { createWorkloadClaimsVerifier } from '../../azure-data-plane/src/workload-token-auth.mjs';

const lower = value => String(value ?? '').toLowerCase();

// Control-plane permissions of the built-in roles that govern ARM access (public role definitions, not credentials).
export const armBuiltinRoles = {
  '28bf596f-4eb7-45ce-b5bc-6cf482fec137': { name: 'Locks Contributor', actions: ['Microsoft.Authorization/locks/read', 'Microsoft.Authorization/locks/write', 'Microsoft.Authorization/locks/delete'], notActions: [] },
  '8e3af657-a8ff-443c-a75c-2fe8c4bcb635': { name: 'Owner', actions: ['*'], notActions: [] },
  'b24988ac-6180-42a0-ab88-20f7382dd24c': { name: 'Contributor', actions: ['*'], notActions: ['Microsoft.Authorization/*/Delete', 'Microsoft.Authorization/*/Write',
    'Microsoft.Authorization/elevateAccess/Action', 'Microsoft.Blueprint/blueprintAssignments/write', 'Microsoft.Blueprint/blueprintAssignments/delete',
    'Microsoft.Compute/galleries/share/action', 'Microsoft.Purview/consents/write', 'Microsoft.Purview/consents/delete',
    'Microsoft.Resources/deploymentStacks/manageDenySetting/action', 'Microsoft.Subscription/cancel/action', 'Microsoft.Subscription/enable/action'] },
  'acdd72a7-3385-48ef-bd42-f606fba81ae7': { name: 'Reader', actions: ['*/read'], notActions: [] },
  '18d7d88d-d35e-4fb5-a5c3-7773c20a72d9': { name: 'User Access Administrator', actions: ['*/read', 'Microsoft.Authorization/*', 'Microsoft.Support/*'], notActions: [] },
  'f58310d9-a9f6-439a-9e8d-f62e7b41a168': { name: 'Role Based Access Control Administrator', actions: ['Microsoft.Authorization/roleAssignments/write',
    'Microsoft.Authorization/roleAssignments/delete', '*/read', 'Microsoft.Support/*'], notActions: [] },
};

/** A request target as the management API reads it: a by-ID SDK call may prefix the absolute ARM resource ID with a second slash. */
export function armTarget(target) {
  return String(target).replace(/^\/\/(?=subscriptions\/)/i, '/');
}

/**
 * A management request target as a URL, with the path the handler acts on. Every guard, fault rule and record reads the
 * path here too, so that none of them sees another path than the handler. Throws for a target the handler refuses.
 */
export function armRequestPath(target) {
  const url = new URL(armTarget(target), 'http://localhost');
  return { url, pathname: settledPath(url.pathname) };
}

// Operations whose last segment is an argument, not a resource name, with the kind Azure's action ends in.
const argumentOperations = {
  POST: { suffix: 'action', types: ['microsoft.search/searchservices/regenerateadminkey', 'microsoft.search/searchservices/createquerykey'] },
  DELETE: { suffix: 'delete', types: ['microsoft.search/searchservices/deletequerykey'] },
};

// Reads of a subscription or a resource group that are not resources of a provider.
const scopeReads = { subscription: ['locations', 'providers', 'resources', 'tagnames'], group: ['resources'] };

/** The subscription or group of a list that Azure cuts down to what the caller may read, or null for any other path. */
export function filteredListScope(method, pathname) {
  const parts = segments(settledPath(pathname)), size = lower(parts[2]) === 'resourcegroups' && parts.length > 4 ? 4 : 2;
  const [kind, ...rest] = parts.slice(size).map(lower);
  const list = rest.length ? kind === 'providers' && rest.length === 2 : ['resourcegroups', 'resources'].includes(kind);
  return method === 'GET' && lower(parts[0]) === 'subscriptions' && list ? `/${parts.slice(0, size).join('/')}` : null;
}

/** True for a read of Azure outside any subscription, such as the subscription list, which needs a valid token only. The local routes are for the administrator. */
export function isTenantRead(method, pathname) {
  const parts = segments(pathname);
  return ['GET', 'HEAD'].includes(method) && lower(parts[0]) !== '_globalstack' && !(lower(parts[0]) === 'subscriptions' && parts.length > 1);
}

/**
 * Scope (the target resource ID) and action for an ARM request path, or null when none can be told.
 * Read from the route the handlers use, so that the action is checked on the resource they act on.
 */
export function armRequestAction(method, pathname) {
  const settled = settledPath(pathname), route = normalizeProviderRoute(parseProviderRoute(settled));
  const parts = route?.typePath ? [...segments(settled).slice(0, 5), route.providerNamespace, ...route.typePath.split('/')] : segments(settled);
  if (lower(parts[0]) !== 'subscriptions' || !parts[1]) return null;
  const verb = { GET: 'read', HEAD: 'read', PUT: 'write', PATCH: 'write', DELETE: 'delete' }[method];
  // Apart from a known extension, only a type position can start a provider section.
  const providers = parts.findLastIndex((part, i) => startsExtension(parts, i) || (i % 2 === 0 && i + 2 < parts.length && lower(part) === 'providers'));
  if (providers < 0) {
    if (parts.length <= 2) return verb ? { scope: `/subscriptions/${parts[1]}`, action: `Microsoft.Resources/subscriptions/${verb}` } : null;
    if (lower(parts[2]) === 'resourcegroups' && parts.length <= 4) {
      const scope = parts.length === 4 ? `/subscriptions/${parts[1]}/resourceGroups/${parts[3]}` : `/subscriptions/${parts[1]}`;
      return verb ? { scope, action: `Microsoft.Resources/subscriptions/${parts.length === 4 ? 'resourceGroups' : 'resourcegroups'}/${verb}` } : null;
    }
    if (verb === 'read' && scopeReads.subscription.includes(lower(parts[2]))) {
      return { scope: `/subscriptions/${parts[1]}`, action: `Microsoft.Resources/subscriptions/${parts[2]}/read` };
    }
    if (verb === 'read' && lower(parts[2]) === 'resourcegroups' && parts.length === 5 && scopeReads.group.includes(lower(parts[4]))) {
      return { scope: `/subscriptions/${parts[1]}/resourceGroups/${parts[3]}`, action: `Microsoft.Resources/subscriptions/resourceGroups/${parts[4]}/read` };
    }
    return null;
  }
  const namespace = parts[providers + 1], rest = parts.slice(providers + 2);
  if (!namespace || !rest.length) return null;
  const types = rest.filter((_, i) => i % 2 === 0), names = rest.filter((_, i) => i % 2 === 1);
  const base = parts.slice(0, providers).join('/');
  const withArgument = rest.length % 2 === 0 ? argumentOperations[method] : null;
  if (withArgument?.types.includes(lower(`${namespace}/${types.join('/')}`))) {
    return { scope: `/${base}/providers/${namespace}/${rest.slice(0, -2).join('/')}`, action: `${namespace}/${types.join('/')}/${withArgument.suffix}` };
  }
  if (method === 'POST') {
    // Gate both name probes with the provider's subscription-level availability read.
    if (isVaultNameCheck(parts)) {
      return { scope: `/${base}`, action: 'Microsoft.KeyVault/checkNameAvailability/read' };
    }
    if (rest.length % 2 === 0) return null;
    if (rest.length === 1) {
      return { scope: `/${base}`, action: `${namespace}/${rest[0]}/${lower(rest[0]) === 'checknameavailability' ? 'read' : 'action'}` };
    }
    const action = types.pop();
    return { scope: `/${base}/providers/${namespace}/${rest.slice(0, -1).join('/')}`, action: `${namespace}/${types.join('/')}/${action}/action` };
  }
  if (!verb) return null;
  // The activity log is that of the scope it is asked at; management names no resource.
  if (verb === 'read' && lower(rest.join('/')) === 'eventtypes/management/values' && lower(namespace) === 'microsoft.insights') return { scope: `/${base}`, action: `${namespace}/${types.join('/')}/${verb}` };
  const scope = rest.length % 2 === 0 ? `/${base}/providers/${namespace}/${rest.join('/')}` : names.length ? `/${base}/providers/${namespace}/${rest.slice(0, -1).join('/')}`
    // Azure names the provider in the scope of a list, except in one of the whole subscription.
    : `/${base}${providers > 2 ? `/providers/${namespace}` : ''}`;
  return { scope, action: `${namespace}/${types.join('/')}/${verb}` };
}

/**
 * Opt-in ARM authorization fidelity. The local token is a subscription Owner, and so is the public one unless it is null; other callers present workload tokens
 * for https://management.azure.com from a configured trust and are authorized by the role assignments in the store.
 */
export function createArmAuthorizer({ store, trusts = [], localToken, publicToken = 'globalstack-local-token', administrator = null, subscriptionId }) {
  const verify = trusts.length ? createWorkloadClaimsVerifier({ trusts, audienceCase: false, audiences: ['https://management.azure.com', 'https://management.azure.com/', 'https://management.core.windows.net', 'https://management.core.windows.net/'] }) : null;
  async function caller(req) {
    const token = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''))?.[1];
    if (isSecret(token, localToken) || isSecret(token, publicToken)) return { principal: 'globalstack-local-administrator', owner: true };
    const claims = verify ? await verify({ authorization: `Bearer ${token ?? ''}`, subscription: subscriptionId() }) : null;
    // A signed token of the administrator's own application, from a sign-in that did not get the local token.
    if (claims && administrator && claims.principal === lower(administrator.objectId) && lower(claims.client) === lower(administrator.clientId) && !claims.signedInUser) {
      return { principal: 'globalstack-local-administrator', owner: true };
    }
    return claims ? { principal: claims.principal, client: claims.signedInUser ? null : claims.client, owner: false, deployer: { objectId: claims.principal, tenantId: claims.tenant },
      signedInUser: claims.signedInUser, displayName: claims.displayName, userPrincipalName: claims.userPrincipalName } : null;
  }
  const assignmentsOf = who => assignmentsFor(store.resources, who.principal);
  function decide(who, scope, action, requested = null, assignments = null) {
    if (who?.owner) return true;
    if (!who?.principal) return false;
    const existing = requested?.existingId ? store.resources.get(lower(requested.existingId))?.properties : null;
    const request = { action, requested: requested?.properties ?? null, existing, pending: requested?.pending };
    const checked = new Set();
    for (const { properties } of assignments ?? heldOver(store.resources, who.principal, lower(scope))) {
      // Assignment conditions constrain delegation and never grant an unrecognized operation.
      if (!isUnconditional(properties) && (typeof properties.condition !== 'string' || !properties.condition
        || (properties.conditionVersion ?? '2.0') !== '2.0'
        || !evaluateDelegationCondition(properties.condition, request))) continue;
      const key = `${lower(properties.roleDefinitionId)} ${lower(properties.scope)}`;
      if (checked.has(key)) continue;
      checked.add(key);
      if (grants(rolePermissions(store, properties.roleDefinitionId, properties.scope), { action }, request)) return true;
    }
    return false;
  }
  /** True when the caller has any role above, at or below a scope. Azure then answers a list with the items the caller may read. */
  const present = (who, scope) => who.owner || assignmentsOf(who).some(({ properties }) => {
    const target = lower(scope), assigned = lower(properties.scope);
    return assigned !== ''
      && (`${target}/`.startsWith(`${assigned}/`) || `${assigned}/`.startsWith(`${target}/`));
  });
  /** `allowed` for many scopes of one request: the assignments at each scope are read once for an action. */
  function allowedAmong(who) {
    const byScope = Map.groupBy(assignmentsOf(who), item => lower(item.properties.scope)), decided = new Map();
    return (target, action) => {
      const id = lower(target);
      const scopes = id.split('/', 66).length < 66 ? selfAndAbove(id) : [...byScope.keys()].filter(scope => id === scope || id.startsWith(scope + '/'));
      return [...scopes].some(scope => {
        const key = `${lower(action)} ${scope}`;
        if (!byScope.has(scope)) return false;
        if (!decided.has(key)) decided.set(key, decide(who, target, action, null, byScope.get(scope)));
        return decided.get(key);
      });
    };
  }
  /** A list with only the items the caller may read, or null for a body without resource IDs. */
  function readable(who, body) {
    if (!Array.isArray(body?.value) || body.value.some(item => typeof item?.id !== 'string')) return null;
    const may = allowedAmong(who);
    const value = body.value.filter(({ id }) => { const item = armRequestAction('GET', id); return item !== null && may(item.scope, item.action); });
    return { value, ...(body.nextLink ? { nextLink: body.nextLink } : {}) };
  }
  const denial = (who, scope, action) => ({ code: 'AuthorizationFailed', message: `The client '${who?.client ?? who?.principal ?? 'unknown'}' with object id '${who?.principal ?? 'unknown'}' does not have authorization to perform action '${action}' over scope '${scope}' or the scope is invalid. If access was recently granted, please refresh your credentials.` });
  const linkedDenial = (who, scope, action, linked) => ({ code: 'LinkedAuthorizationFailed', message: `The client '${who.client ?? who.principal}' with object id '${who.principal}' has permission to perform action '${action}' on scope '${scope}'; however, it does not have permission to perform action '${linked.action}' on the linked scope(s) '${linked.id}' or the linked scope(s) are invalid.` });
  return { caller, decide, allowed: decide, allowedAmong, present, readable, denial, linkedDenial };
}
