// Only store-owned records have stable IDs. A raw Map write can introduce
// arbitrary mutable aliases, so fall back to scanning until the next clear.
export class GroupInventory extends Map {
  // undefined waits for demand, null means raw writes require a scan.
  #groups;
  #automatic;
  #reads = 0;

  constructor(automatic = false) {
    super();
    this.#automatic = automatic;
    this.clear();
  }

  #prepare() {
    if (this.#groups !== undefined || this.size < 1024 || ++this.#reads < 3) return;
    // Records may have changed since insertion. Validate the whole map
    // before fixing any IDs or publishing membership.
    for (const [key, record] of this) {
      const id = Object.getOwnPropertyDescriptor(record ?? {}, 'id')?.value;
      if (typeof id !== 'string' || id.toLowerCase() !== key) {
        this.#groups = null;
        return;
      }
    }
    this.#groups = new Map();
    for (const [key, record] of this) this.#add(key, record);
  }

  set(key, value) {
    this.#groups = null;
    return super.set(key, value);
  }

  setOwned(key, value) {
    if (this.#groups === undefined) return super.set(key, value);
    if (!this.#groups || typeof value?.id !== 'string' || value.id.toLowerCase() !== key) {
      return this.set(key, value);
    }
    this.#add(key, value);
    return super.set(key, value);
  }

  #add(key, value) {
    const group = groupPrefix(key);
    if (group) {
      if (!this.#groups.has(group)) this.#groups.set(group, new Set());
      this.#groups.get(group).add(key);
    }
    // Only the identity is fixed. Provisioning and properties remain mutable.
    Object.defineProperty(value, 'id', { writable: false, configurable: false });
  }

  delete(key) {
    if (!super.delete(key)) return false;
    if (this.#groups) {
      const prefix = groupPrefix(key);
      const entries = this.#groups.get(prefix);
      if (entries?.delete(key) && !entries.size) this.#groups.delete(prefix);
    }
    return true;
  }

  clear() {
    super.clear();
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
