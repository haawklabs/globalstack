const typeKey = record => typeof record?.type === 'string' ? record.type.toLowerCase() : '';

/** A resource map that also keeps the keys of each resource type, so a lookup by type does not scan every record. */
export class TypedInventory extends Map {
  #types = new Map();
  #typeOf = new Map();

  set(key, value) {
    const type = typeKey(value);
    const previous = this.#typeOf.get(key);
    if (previous !== type) {
      if (previous !== undefined) this.#drop(previous, key);
      if (!this.#types.has(type)) this.#types.set(type, new Set());
      this.#types.get(type).add(key);
      this.#typeOf.set(key, type);
    }
    return super.set(key, value);
  }

  delete(key) {
    const previous = this.#typeOf.get(key);
    if (previous !== undefined) { this.#drop(previous, key); this.#typeOf.delete(key); }
    return super.delete(key);
  }

  clear() {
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
