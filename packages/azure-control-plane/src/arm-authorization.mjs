import { isSecret } from '../../core/src/local-keys.mjs';
import { customRoleAtScope } from './builtin-role-definitions.mjs';
import { normalizeProviderRoute, parseProviderRoute, segments, settledPath, startsExtension } from './server-support.mjs';
import { wildcardLimits, wildcardMatches } from '../../core/src/wildcard-match.mjs';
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

// Azure action patterns use * as a wildcard and compare case-insensitively. A pattern past the length bound matches no
// action, so it grants nothing; where a match takes access away, such a pattern counts as a match.
// An action with a line break in it, which only a malformed path produces, matches no pattern.
const matches = (pattern, action) => !/[\n\r\u2028\u2029]/.test(action) && wildcardMatches(pattern, action);
const tooLong = pattern => String(pattern ?? '').length > wildcardLimits.length;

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

// The constrained-delegation subset of role assignment conditions: ActionMatches, the RoleDefinitionId,
// PrincipalId and PrincipalType attributes with GUID or string set comparisons, and !, AND, OR, parentheses.
// Anything else does not parse, and an unparsable condition grants nothing.
// A comparison is null without a value. Everything here returns the set of results that are still possible: one, except
// for an attribute that `request.pending` names because its value is not known yet. A request passes while true is possible.
const truth = [false, null, true];
const combined = (pick, left, right) => new Set([...left].flatMap(a => [...right].map(b => truth[pick(truth.indexOf(a), truth.indexOf(b))])));
export function evaluateDelegationCondition(condition, request) {
  const text = String(condition);
  let position = 0;
  const skip = () => { while (/\s/.test(text[position] ?? '')) position += 1; };
  const take = pattern => { skip(); const match = pattern.exec(text.slice(position)); if (!match || match.index !== 0) return null; position += match[0].length; return match; };
  const fail = () => { throw new Error('unsupported condition'); };
  const attributes = { roledefinitionid: 'roleDefinitionId', principalid: 'principalId', principaltype: 'principalType' };
  function primary() {
    if (take(/^!/)) return new Set([...primary()].map(value => (value === null ? null : !value)));
    if (take(/^\(/)) { const value = disjunction(); if (!take(/^\)/)) fail(); return value; }
    const action = take(/^ActionMatches\s*\{\s*'([^']+)'\s*\}/i);
    if (action) return tooLong(action[1]) ? fail() : new Set([matches(action[1], request.action)]);
    const attribute = take(/^@(Request|Resource)\[Microsoft\.Authorization\/roleAssignments:(RoleDefinitionId|PrincipalId|PrincipalType)\]\s*(ForAnyOfAnyValues:|ForAnyOfAllValues:|ForAllOfAnyValues:|ForAllOfAllValues:)?(GuidEquals|GuidNotEquals|StringEqualsIgnoreCase|StringNotEqualsIgnoreCase|StringEquals|StringNotEquals)\s*/i);
    if (!attribute) fail();
    const values = take(/^\{([^}]*)\}/) ?? take(/^'([^']*)'/) ?? fail();
    const wanted = values[1].split(',').map(item => lower(item.trim().replace(/^'|'$/g, ''))).filter(Boolean);
    const source = attribute[1].toLowerCase() === 'request' ? request.requested : request.existing;
    const raw = lower(source?.[attributes[attribute[2].toLowerCase()]]);
    if (attribute[1].toLowerCase() === 'request' && request.pending?.includes(attributes[attribute[2].toLowerCase()])) return new Set(truth);
    // Without the value to compare, neither the comparison nor its negation holds.
    if (!raw && attribute[1].toLowerCase() === (/\/write$/i.test(request.action) ? 'request' : 'resource')) return new Set([null]);
    // RoleDefinitionId is compared by its GUID, whether the request carries the GUID or the full definition ID.
    const actual = attribute[2].toLowerCase() === 'roledefinitionid' ? raw.split('/').at(-1) : raw;
    const negate = /Not/i.test(attribute[4]);
    const found = wanted.includes(actual);
    return new Set([negate ? !found : found]);
  }
  function conjunction() { let value = primary(); while (take(/^AND\b/i)) { const next = primary(); value = combined(Math.min, value, next); } return value; }
  function disjunction() { let value = conjunction(); while (take(/^OR\b/i)) { const next = conjunction(); value = combined(Math.max, value, next); } return value; }
  try { const value = disjunction(); skip(); return position === text.length && value.has(true); }
  catch { return false; }
}

const roleGuid = id => /\/roleDefinitions\/([0-9a-f-]{36})$/i.exec(String(id ?? ''))?.[1]?.toLowerCase() ?? null;

function rolePermissions(store, roleDefinitionId, scope) {
  const guid = roleGuid(roleDefinitionId);
  if (guid && armBuiltinRoles[guid]) return [armBuiltinRoles[guid]];
  const custom = guid && customRoleAtScope(store, roleDefinitionId, scope);
  return (custom?.properties?.permissions ?? []).map(item => ({ actions: item.actions ?? [], notActions: item.notActions ?? [] }));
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
  const isAssignment = (item, who) => lower(item.type) === 'microsoft.authorization/roleassignments' && lower(item.properties?.principalId) === who.principal;
  const assignmentsOf = who => [...store.resources.values()].filter(item => isAssignment(item, who));
  function allowed(who, scope, action, requested = null, assignments = null) {
    if (who?.owner) return true;
    if (!who?.principal) return false;
    const target = lower(scope);
    const existing = requested?.existingId ? store.resources.get(lower(requested.existingId))?.properties : null;
    const grantsByRole = new Map();
    let granted = false;
    for (const assignment of assignments ?? store.resources.values()) {
      if (!isAssignment(assignment, who)) continue;
      const properties = assignment.properties ?? {}, assigned = lower(properties.scope);
      if (!assigned || !(target === assigned || target.startsWith(`${assigned}/`))) continue;
      const key = JSON.stringify([assigned, lower(properties.roleDefinitionId)]);
      if (!grantsByRole.has(key)) {
        const permissions = rolePermissions(store, properties.roleDefinitionId, assigned);
        grantsByRole.set(key, permissions.some(item => item.actions.some(pattern => matches(pattern, action))
          && !item.notActions.some(pattern => tooLong(pattern) || matches(pattern, action))));
      }
      if (!grantsByRole.get(key)) continue;
      // A stored assignment with a condition that cannot be read grants nothing.
      if ([properties.condition, properties.conditionVersion].some(item => typeof (item ?? '') !== 'string')) continue;
      if (properties.condition) {
        if ((properties.conditionVersion ?? '2.0') !== '2.0') continue;
        if (!/^microsoft\.authorization\/roleassignments\/(write|delete)$/i.test(action)) { granted = true; continue; }
        if (!evaluateDelegationCondition(properties.condition, { action, requested: requested?.properties ?? null, existing, pending: requested?.pending })) continue;
      }
      granted = true;
    }
    return granted;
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
      const parts = lower(target).split('/');
      return parts.some((_, i) => {
        const scope = parts.slice(0, i + 1).join('/'), key = `${lower(action)} ${scope}`;
        if (!byScope.has(scope)) return false;
        if (!decided.has(key)) decided.set(key, allowed(who, target, action, null, byScope.get(scope)));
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
  return { caller, allowed, allowedAmong, present, readable, denial, linkedDenial };
}
