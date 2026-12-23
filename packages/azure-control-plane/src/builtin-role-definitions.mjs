import { readFileSync } from 'node:fs';

// Azure's built-in role definitions as listed by the Authorization API on 2026-12-09: public catalog data, no tenant content.
// Three descriptions use a hyphen where Azure has a long dash.
let catalog = null;
function builtinRoles() {
  catalog ??= JSON.parse(readFileSync(new URL('./data/builtin-role-definitions.json', import.meta.url), 'utf8'));
  return catalog;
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
  const role = builtinRoles().find(item => item.id === String(guid).toLowerCase());
  return role ? definition(role, subscriptionId, apiVersion) : null;
}

/**
 * Role definitions visible in a subscription: the built-in catalog followed by `custom` ones from the store.
 * Returns null for a $filter this list does not implement.
 */
export function listRoleDefinitions({ subscriptionId, apiVersion, filter = null, custom = [] }) {
  const all = () => [...builtinRoles().map(role => definition(role, subscriptionId, apiVersion)), ...custom];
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
