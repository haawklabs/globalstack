import { canonicalResourceId } from '../../core/src/resource-type-names.mjs';

const type = 'Microsoft.Authorization/locks';
const suffix = '/providers/' + type;
const error = (status, code, message) => ({ status, body: { error: { code, message } } });
// Both paths in lower case.
export const within = (path, scope) => path === scope || path.startsWith(scope + '/');
const scopeOf = lock => lock.id.slice(0, -(suffix.length + lock.name.length + 1));

export function managementLock(store, method, scope, name, body, atScope = false) {
  const base = scope.toLowerCase();
  if (!/^\/subscriptions\/[^/]+(?:\/resourcegroups\/[^/]+)?(?:\/providers\/[^/]+(?:\/[^/]+\/[^/]+)+)?$/i.test(scope)) {
    return error(400, 'InvalidScope', 'Expected a subscription, resource group or resource scope.');
  }
  const locks = store.managementLocks;
  if (!name && method === 'GET') {
    const value = [...locks.values()].filter(lock => {
      const parent = scopeOf(lock).toLowerCase();
      return atScope ? within(base, parent) : within(parent, base);
    });
    return { status: 200, body: { value } };
  }
  if (!name || /[/\\?#]/.test(name)) return error(400, 'InvalidResourceName', 'A lock name is required.');
  const id = canonicalResourceId(scope) + suffix + '/' + name;
  const key = id.toLowerCase();
  const existing = locks.get(key);
  if (method === 'GET') return existing ? { status: 200, body: existing }
    : error(404, 'LockNotFound', "The lock '" + name + "' could not be found.");
  if (method === 'DELETE') return { status: locks.delete(key) ? 200 : 204 };
  if (method !== 'PUT') return error(405, 'MethodNotAllowed', 'Unsupported lock operation.');
  const { level, notes, owners } = body?.properties ?? {};
  const invalid = validateLockLevel(level);
  if (invalid) return invalid;
  const parts = scope.split('/');
  if (parts.length === 5 && !store.getResourceGroup(parts[2], parts[4])) {
    return error(404, 'ResourceGroupNotFound', "Resource group '" + parts[4] + "' could not be found.");
  }
  if (parts.length > 5 && !store.resources.has(base)) return error(404, 'ResourceNotFound', "Resource '" + scope + "' was not found.");
  const resource = { id, name, type, properties: { level, notes, owners } };
  locks.set(key, resource);
  return { status: existing ? 200 : 201, body: resource };
}

// Management-plane mutations only. Lock administration must remain possible under ReadOnly.
export function lockedOperation(store, method, id) {
  if (!store.managementLocks.size || !['PUT', 'PATCH', 'POST', 'DELETE'].includes(method)) return null;
  const deleting = method === 'DELETE';
  const target = method === 'POST' ? id.slice(0, id.lastIndexOf('/')) : id;
  const path = target.toLowerCase();
  const blocked = new Set();
  for (const lock of store.managementLocks.values()) {
    if (!deleting && lock.properties.level !== 'ReadOnly') continue;
    const scope = scopeOf(lock);
    const base = scope.toLowerCase();
    if (within(path, base) || (deleting && within(base, path))) blocked.add(scope);
  }
  if (!blocked.size) return null;
  return error(409, 'ScopeLocked', "The scope '" + target + "' cannot perform " + (deleting ? 'delete' : 'write') +
    " operation because following scope(s) are locked: '" + [...blocked].join("', '") + "'. Please remove the lock and try again.");
}

export function validateLockLevel(level) {
  if (!['CanNotDelete', 'ReadOnly'].includes(level)) {
    return error(400, 'InvalidRequestContent', 'A lock level must be CanNotDelete or ReadOnly.');
  }
  return null;
}
