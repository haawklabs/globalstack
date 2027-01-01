import { builtinRolePermissions, customRoleAtScope } from './builtin-role-definitions.mjs';
import { wildcardLimits, wildcardMatches } from '../../core/src/wildcard-match.mjs';

const lower = value => String(value ?? '').toLowerCase();

/** The attributes of a role assignment that a condition can ask for. */
export const delegationAttributes = ['roleDefinitionId', 'principalId', 'principalType'];

// Azure action patterns use * as a wildcard and compare case-insensitively. A pattern past the length bound matches no
// action, so it grants nothing; where a match takes access away, such a pattern counts as a match.
// An action with a line break in it, which only a malformed path produces, matches no pattern.
const matches = (pattern, action) => !/[\n\r\u2028\u2029]/.test(action) && wildcardMatches(pattern, action);
const tooLong = pattern => String(pattern ?? '').length > wildcardLimits.length;

// The constrained-delegation subset of role assignment conditions: ActionMatches, the RoleDefinitionId,
// PrincipalId and PrincipalType attributes with GUID or string set comparisons, and !, AND, OR, parentheses.
// Anything else does not parse, and an unparsable condition grants nothing.
// A comparison is null without a value. Everything here returns the set of results that are still possible: one, except
// for an attribute that `request.pending` names because its value is not known yet. A request passes while true is possible.
const truth = [false, null, true];
const combined = (pick, left, right) => new Set([...left].flatMap(a => [...right].map(b => truth[pick(truth.indexOf(a), truth.indexOf(b))])));
export function evaluateDelegationCondition(condition, request, definite = false) {
  if (typeof condition !== 'string' || condition.length > 8192) return false;
  const text = condition;
  let position = 0;
  const skip = () => { while (/\s/.test(text[position] ?? '')) position += 1; };
  const take = pattern => { skip(); const match = pattern.exec(text.slice(position)); if (!match || match.index !== 0) return null; position += match[0].length; return match; };
  const fail = () => { throw new Error('unsupported condition'); };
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
    const name = delegationAttributes.find(known => known.toLowerCase() === attribute[2].toLowerCase()), raw = lower(source?.[name]);
    if (attribute[1].toLowerCase() === 'request' && request.pending?.includes(name)) return new Set(truth);
    // Without the value to compare, neither the comparison nor its negation holds.
    if (!raw && attribute[1].toLowerCase() === (/\/write$/i.test(request.action) ? 'request' : 'resource')) return new Set([null]);
    // RoleDefinitionId is compared by its GUID, whether the request carries the GUID or the full definition ID.
    const actual = attribute[2].toLowerCase() === 'roledefinitionid' ? raw.split('/').at(-1) : raw;
    const negate = /Not/i.test(attribute[4]);
    // Some built-in roles write a GUID without its dashes.
    const plain = value => (/^Guid/i.test(attribute[4]) ? value.replaceAll('-', '') : value), found = wanted.some(value => plain(value) === plain(actual));
    return new Set([negate ? !found : found]);
  }
  function conjunction() { let value = primary(); while (take(/^AND\b/i)) { const next = primary(); value = combined(Math.min, value, next); } return value; }
  function disjunction() { let value = conjunction(); while (take(/^OR\b/i)) { const next = conjunction(); value = combined(Math.max, value, next); } return value; }
  try { const value = disjunction(); skip(); return position === text.length && value.has(true) && (!definite || value.size === 1); }
  catch { return false; }
}

export const guid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : undefined;

/** The GUID in a role definition ID. Built-in roles are independent of the subscription in the ID. */
export const roleGuid = id => typeof id === 'string' ? guid(/\/providers\/Microsoft\.Authorization\/roleDefinitions\/([^/]+)$/i.exec(id)?.[1]) : undefined;

/** The permission blocks of a role assigned at a scope. A custom role has them only inside its assignable scopes. */
export function rolePermissions(store, roleDefinitionId, scope) {
  const guid = roleGuid(roleDefinitionId);
  if (!guid) return [];
  const permissions = builtinRolePermissions(guid) ?? customRoleAtScope(store, roleDefinitionId, scope)?.properties?.permissions;
  return Array.isArray(permissions) ? permissions : [];
}

/**
 * True when one of the permission blocks grants an action, or a data action with `data`. An exclusion counts inside its own
 * block only. With `named`, a pattern that starts with a wildcard does not count.
 */
export function grants(permissions, { action, data = false, named = false }, request = { action }, definite = false) {
  const [granting, excluding] = data ? ['dataActions', 'notDataActions'] : ['actions', 'notActions'];
  return permissions.some(block => {
    const patterns = block?.[granting], exclusions = block?.[excluding];
    return Array.isArray(patterns) && (exclusions === undefined || Array.isArray(exclusions))
      && patterns.some(pattern => typeof pattern === 'string' && !(named && pattern.startsWith('*')) && matches(pattern, action))
      && !(exclusions ?? []).some(pattern => typeof pattern !== 'string' || tooLong(pattern) || matches(pattern, action))
      && (block.condition == null || block.condition === '' || (request && (block.conditionVersion ?? '2.0') === '2.0'
        && evaluateDelegationCondition(block.condition, request, definite)));
  });
}
