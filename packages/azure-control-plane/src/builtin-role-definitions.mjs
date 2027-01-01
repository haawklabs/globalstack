import { readFileSync } from 'node:fs';

// Public built-ins from the Authorization API. The preview includes assignment conditions.
// Keep the delta separate until the next full refresh of the December 9 snapshot.
let catalog;
function builtinRoles() {
  if (!catalog) {
    const base = JSON.parse(readFileSync(new URL('./data/builtin-role-definitions.json', import.meta.url), 'utf8'));
    const updates = JSON.parse(readFileSync(new URL('./data/builtin-role-updates.json', import.meta.url), 'utf8'));
    catalog = new Map([...base, ...updates].map(role => [role.id, role]));
  }
  return catalog;
}

export function isBuiltinRole(guid) {
  return builtinRoles().has(guid);
}

/** The permission blocks of the built-in role with this GUID in lower case, or null. */
export function builtinRolePermissions(guid) {
  return builtinRoles().get(guid)?.permissions ?? null;
}

export function listBuiltinRoles() {
  return [...builtinRoles().values()];
}

export function customRoleAtScope(store, id, scope) {
  if (typeof scope !== 'string' || typeof id !== 'string') return null;
  const key = id.toLowerCase(), target = scope.toLowerCase();
  const role = store?.resources.get(key);
  if (role?.type !== 'Microsoft.Authorization/roleDefinitions' || key.split('/', 4)[2] !== target.split('/', 4)[2]) return null;
  const scopes = role.properties?.assignableScopes;
  return Array.isArray(scopes) && scopes.some(value => typeof value === 'string' && value
    && (target === value.toLowerCase() || target.startsWith(value.toLowerCase() + '/'))) ? role : null;
}

// The stable API projects four action lists. Keep the preview conditions in the catalog.
const actionLists = ({ actions, notActions, dataActions, notDataActions }) =>
  ({ actions, notActions, dataActions, notDataActions });

const definition = (role, subscriptionId, apiVersion) => ({
  properties: {
    roleName: role.roleName,
    type: 'BuiltInRole',
    description: role.description,
    assignableScopes: ['/'],
    permissions: apiVersion === '2022-04-01' ? role.permissions.map(actionLists) : role.permissions,
    createdOn: role.createdOn,
    updatedOn: role.updatedOn,
    createdBy: null,
    updatedBy: null,
  },
  id: `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/${role.id}`,
  type: 'Microsoft.Authorization/roleDefinitions',
  name: role.id,
});

/** The built-in role definition with this GUID, or null. */
export function builtinRoleDefinition(guid, subscriptionId, apiVersion) {
  const role = builtinRoles().get(String(guid).toLowerCase());
  return role ? definition(role, subscriptionId, apiVersion) : null;
}

/**
 * Role definitions visible in a subscription: the built-in catalog followed by `custom` ones from the store.
 * Returns null for a $filter this list does not implement.
 */
export function listRoleDefinitions({ subscriptionId, apiVersion, filter = null, custom = [] }) {
  const all = () => Array.from(builtinRoles().values(), role => definition(role, subscriptionId, apiVersion)).concat(custom);
  const text = String(filter ?? '').trim();
  if (!text || /^atScope(AndBelow)?\(\)$/i.test(text)) return all();
  const byName = /^roleName\s+eq\s+'((?:[^']|'')*)'$/i.exec(text);
  if (byName) {
    const wanted = byName[1].replaceAll("''", "'").toLowerCase();
    return all().filter(item => String(item.properties?.roleName).toLowerCase() === wanted);
  }
  const byType = /^type\s+eq\s+'(BuiltInRole|CustomRole)'$/i.exec(text);
  if (byType) return all().filter(item => String(item.properties?.type).toLowerCase() === byType[1].toLowerCase());
  return null;
}
