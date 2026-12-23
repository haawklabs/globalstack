// Only store-owned records have stable IDs. A raw Map write can introduce
// arbitrary mutable aliases, so fall back to scanning until the next clear.
export class GroupInventory extends Map {
  #groups = new Map();

  set(key, value) {
    this.#groups = null;
    return super.set(key, value);
  }

  setOwned(key, value) {
    if (!this.#groups || typeof value?.id !== 'string' || value.id.toLowerCase() !== key) {
      return this.set(key, value);
    }
    const group = groupPrefix(key);
    if (group && !this.has(key)) {
      if (!this.#groups.has(group)) this.#groups.set(group, new Set());
      this.#groups.get(group).add(key);
    }
    // Only the identity is fixed. Provisioning and properties remain mutable.
    Object.defineProperty(value, 'id', { writable: false, configurable: false });
    return super.set(key, value);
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
    this.#groups = new Map();
  }

  groupKeys(prefix) {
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
