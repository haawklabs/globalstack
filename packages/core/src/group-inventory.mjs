import { endpointConnections } from './linked-properties.mjs';

const typeKey = record => typeof record?.type === 'string' ? record.type.toLowerCase() : '';

/** One principal holds a role at a scope once. This is under what the inventory links the assignment that does. The GUID tells the role, as in authorization: the ID of a built-in role can name any subscription. */
export const assignmentKey = ({ properties }) => JSON.stringify([properties?.scope, properties?.principalId, typeof properties?.roleDefinitionId === 'string' ? properties.roleDefinitionId.split('/').at(-1) : null]).toLowerCase();

const assignmentType = 'Microsoft.Authorization/roleAssignments';
const lower = value => String(value ?? '').toLowerCase();
const principalKey = principal => JSON.stringify(['principal', lower(principal)]);
export const isUnconditional = ({ condition, conditionVersion }) =>
  (condition == null || condition === '') && (conditionVersion == null || conditionVersion === '');

export function* selfAndAbove(scope) {
  for (let end = scope.length; end > 0; end = scope.lastIndexOf('/', end - 1)) yield scope.slice(0, end);
}

export function effectiveAssignment(item) {
  const lifecycle = item.globalstack?.lifecycleState, state = item.properties?.provisioningState;
  if (item.globalstack?.removedAssignmentScope) return false;
  if (lifecycle?.heldUntil !== undefined && !lifecycle.ended) return item.globalstack.retainedAssignment === true;
  return state === undefined || lower(state) === 'succeeded'
    || item.globalstack?.retainedAssignment === true && lower(state) === 'failed';
}
export const assignmentsAt = (resources, scope) => resources.linkedTo(JSON.stringify(['roleScope', lower(scope)]));

export function assignmentsFor(resources, principal) {
  return (resources.linkedTo?.(principalKey(principal), false) ?? [...resources.values()].filter(item =>
    lower(item.type) === lower(assignmentType) && lower(item.properties?.principalId) === lower(principal))).filter(item => effectiveAssignment(item) && lower(item.properties?.principalId) === lower(principal));
}

export function* heldOver(resources, principal, scope) {
  for (const item of assignmentsFor(resources, principal)) {
    const at = lower(item.properties.scope);
    if (at && (scope === at || scope.startsWith(at + '/'))) yield item;
  }
}

// Lower-case IDs with what is found under each: a scoped resource under its scope and target, what extends a scoped resource, and the connections of a Monitor scope. A role assignment is under its assignmentKey.
const nsgAssociation = id => JSON.stringify(['subnetNsg', lower(id)]);
export const subnetsUsingNsg = (resources, id) => resources.linkedTo(nsgAssociation(id), false);

function indexEntries(key, type, record) {
  if (type === 'microsoft.network/virtualnetworks/subnets') {
    const id = record.properties?.networkSecurityGroup?.id;
    if (id) return [[nsgAssociation(id), record]];
  }
  if (type === 'microsoft.insights/privatelinkscopes/scopedresources') {
    return [[key.slice(0, key.lastIndexOf('/')), record], [String(record.properties?.linkedResourceId).toLowerCase(), record]];
  }
  if (type === 'microsoft.network/privateendpoints') {
    return endpointConnections(record).filter(([id]) => /\/providers\/microsoft\.insights\/privatelinkscopes\/[^/]+$/.test(id));
  }
  const extended = /^.*?\/providers\/microsoft\.insights\/privatelinkscopes\/[^/]+\/scopedresources\/[^/]+(?=\/providers\/)/.exec(key);
  return [...extended ? [[extended[0], record]] : [], ...type === 'microsoft.authorization/roleassignments' ? [[assignmentKey(record), record], [principalKey(record.properties?.principalId), record],
    [JSON.stringify(['roleScope', lower(record.properties?.scope)]), record]] : []];
}

/** A resource map that also keeps the keys of each resource type, so a lookup by type does not scan every record. */
export class TypedInventory extends Map {
  #types = new Map();
  #typeOf = new Map();
  #links = new Map();
  #linksOf = new Map();

  // In the order of the keys, so that it does not depend on earlier writes.
  linkedTo(id, ordered = true) {
    const links = this.#links.get(id);
    if (!links) return [];
    return ordered && links.size > 1 ? [...links].sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([, items]) => items)
      : [...links.values()].flat();
  }

  #link(key, entries) {
    for (const id of this.#linksOf.get(key) ?? []) {
      const links = this.#links.get(id);
      if (links?.delete(key) && !links.size) this.#links.delete(id);
    }
    if (entries.length) this.#linksOf.set(key, entries.map(([id]) => id)); else this.#linksOf.delete(key);
    for (const [id, item] of entries) {
      if (!this.#links.has(id)) this.#links.set(id, new Map());
      const links = this.#links.get(id);
      links.has(key) ? links.get(key).push(item) : links.set(key, [item]);
    }
  }

  set(key, value) {
    const type = typeKey(value);
    const previous = this.#typeOf.get(key);
    this.#link(key, indexEntries(key, type, value));
    if (previous !== type) {
      if (previous !== undefined) this.#drop(previous, key);
      if (!this.#types.has(type)) this.#types.set(type, new Set());
      this.#types.get(type).add(key);
      this.#typeOf.set(key, type);
    }
    return super.set(key, value);
  }

  delete(key) {
    this.#link(key, []);
    const previous = this.#typeOf.get(key);
    if (previous !== undefined) { this.#drop(previous, key); this.#typeOf.delete(key); }
    return super.delete(key);
  }

  clear() {
    this.#links.clear();
    this.#linksOf.clear();
    this.#types.clear();
    this.#typeOf.clear();
    super.clear();
  }

  #drop(type, key) {
    const keys = this.#types.get(type);
    if (keys?.delete(key) && !keys.size) this.#types.delete(type);
  }

  /** Records stored under a resource type, in the order they were first stored. The type is the one each record had when it was stored. */
  ofType(type) {
    const keys = this.#types.get(String(type ?? '').toLowerCase());
    return keys ? Array.from(keys, key => this.get(key)) : [];
  }
}

// Only store-owned records have stable IDs. A raw Map write can introduce
// arbitrary mutable aliases, so fall back to scanning until the next clear.
export class GroupInventory extends TypedInventory {
  // undefined waits for demand, null means raw writes require a scan.
  #groups;
  #automatic;
  #reads = 0;
  #building;

  constructor(automatic = false) {
    super();
    this.#automatic = automatic;
    this.clear();
  }

  #prepare() {
    if (this.#groups !== undefined || this.size < 1024 || ++this.#reads < 3) return;
    // Bound the extra work per lookup. Readers scan until every key is
    // accounted for. Owned replacements and deletes restart construction.
    this.#building ??= { entries: this.entries(), groups: new Map() };
    const { entries, groups } = this.#building;
    for (let remaining = 2048; remaining > 0; remaining--) {
      const entry = entries.next();
      if (entry.done) {
        this.#groups = groups;
        this.#building = undefined;
        return;
      }
      const [key, record] = entry.value;
      const id = Object.getOwnPropertyDescriptor(record ?? {}, 'id')?.value;
      if (typeof id !== 'string' || id.toLowerCase() !== key) {
        this.#building = undefined;
        this.#groups = null;
        return;
      }
      this.#add(key, record, groups);
    }
  }

  set(key, value) {
    this.#groups = null;
    this.#building = undefined;
    return super.set(key, value);
  }

  setOwned(key, value) {
    this.#building = undefined;
    // Not through this.set, which others may have wrapped to see writes.
    if (this.#groups && (typeof value?.id !== 'string' || value.id.toLowerCase() !== key)) this.#groups = null;
    if (this.#groups) this.#add(key, value);
    return super.set(key, value);
  }

  #add(key, value, groups = this.#groups) {
    const group = groupPrefix(key);
    if (group) {
      if (!groups.has(group)) groups.set(group, new Set());
      groups.get(group).add(key);
    }
    // Only the identity is fixed. Provisioning and properties remain mutable.
    Object.defineProperty(value, 'id', { writable: false, configurable: false });
  }

  delete(key) {
    if (!super.delete(key)) return false;
    this.#building = undefined;
    if (this.#groups) {
      const prefix = groupPrefix(key);
      const entries = this.#groups.get(prefix);
      if (entries?.delete(key) && !entries.size) this.#groups.delete(prefix);
    }
    return true;
  }

  clear() {
    super.clear();
    this.#building = undefined;
    this.#groups = this.#automatic ? undefined : new Map();
    this.#reads = 0;
  }

  groupKeys(prefix) {
    this.#prepare();
    if (!this.#groups || groupPrefix(prefix) !== prefix) return null;
    return [...(this.#groups.get(prefix) ?? [])];
  }

  members(prefix) {
    return this.groupKeys(prefix)?.map(key => this.get(key)) ?? null;
  }
}

function groupPrefix(key) {
  const marker = '/providers/';
  const at = key.indexOf(marker);
  return at < 0 ? null : key.slice(0, at + marker.length);
}

export function storeOwnedResource(resources, key, value) {
  if (resources instanceof GroupInventory) resources.setOwned(key, value);
  else resources.set(key, value);
}
