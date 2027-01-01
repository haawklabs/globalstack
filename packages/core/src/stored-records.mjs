import { arrayIndex, indexSlots } from './json-limits.mjs';
import { linkedEntries } from './linked-properties.mjs';

/** The bytes the stored records of an evaluation may take, from the environment. Throws when the setting is not usable. */
export function storedRecordBytes(env = process.env) {
  const bytes = Number(env.GLOBALSTACK_STORED_RECORD_BYTES ?? 32 * 1024 * 1024);
  if (!Number.isInteger(bytes) || bytes < 1) throw new Error('GLOBALSTACK_STORED_RECORD_BYTES must be a positive whole number of bytes.');
  return bytes;
}

/** A write the store refuses as a whole. `status`, `code` and the message are the answer. */
export class StoreRefusal extends Error {
  constructor(status, code, message) { super(message); Object.assign(this, { status, code }); }
}
export const storageLimitCode = 'GlobalStackStorageLimitExceeded';

/** Throws when tags pass the limits Azure documents. Key Vault has its own rules for what is in a vault. */
export function checkTags(type, tags) {
  if (tags === null || typeof tags !== 'object' || /^microsoft\.keyvault\/vaults\//i.test(type)) return;
  const pairs = Object.entries(tags), longest = /^microsoft\.storage\/storageaccounts$/i.test(type) ? 128 : 512;
  // The limits are documented. The codes and messages are not captured from Azure yet.
  if (pairs.length > 50) throw new StoreRefusal(400, 'TooManyTags', `Too many tags specified. Requested tag count - '${pairs.length}'. Maximum number of tags allowed - '50'.`);
  const redact = type === 'Microsoft.Insights/privateLinkScopes';
  for (const [name, value] of pairs) {
    if (name.length > longest) {
      const detail = redact ? '' : ` Following tag name '${name.slice(0, longest)}' exceeded the maximum length.`;
      throw new StoreRefusal(400, 'InvalidTagNameLength', `Tag name too large.${detail} Maximum allowed length for tag name - '${longest}' characters.`);
    }
    if (typeof value === 'string' && value.length > 256) {
      const detail = redact ? '' : ` Following tag value '${value.slice(0, 256)}' exceeded the maximum length.`;
      throw new StoreRefusal(400, 'InvalidTagValueLength', `Tag value too large.${detail} Maximum allowed length for tag value - '256' characters.`);
    }
  }
}

const textBytes = text => Buffer.byteLength(JSON.stringify(text));
const memoryBytes = text => 32 + (/[^\0-\xff]/.test(text) ? 2 : 1) * text.length;

/**
 * What a record counts for: the memory V8 takes for its values, or the size of its indented text in an answer if that is
 * more. So the limit on what is stored also bounds a list of all of it.
 */
export function recordBytes(record) {
  // Objects with the same names in the same order share a description, which can take more than the object itself.
  const shapes = new Map();
  let memory = 0, text = 0;
  const count = (value, depth) => {
    if (typeof value === 'string') { memory += memoryBytes(value); text += 2 * depth + 4 + textBytes(value); return; }
    if (value === null || typeof value !== 'object') { memory += 16; text += 2 * depth + 26; return; }
    memory += 64;
    text += 4 * depth + 8;
    if (Array.isArray(value)) { for (const item of value) count(item, depth + 1); return; }
    const names = Object.keys(value), shape = JSON.stringify(names);
    if (!shapes.has(shape)) {
      memory += 128 + 2 * shape.length + 48 * names.length;
      const indexes = names.filter(name => arrayIndex(name) >= 0);
      shapes.set(shape, indexes.length && 8 * indexSlots(indexes.map(Number)));
    }
    memory += 8 * names.length + shapes.get(shape);
    text += Buffer.byteLength(shape);
    for (const name of names) count(value[name], depth + 1);
  };
  count(record, 2);
  return Math.max(memory, text);
}

// A record counts for itself and for what it adds to the lists of others.
function countedBytes(record) {
  const entries = linkedEntries(record);
  return recordBytes(record) + (entries.length ? recordBytes({ properties: { entries } }) : 0);
}

/**
 * Counts the records in the maps of a store and refuses a write that grows them past `maxBytes`, before anything is
 * written. It also keeps what `atomic` needs to take writes back.
 */
export class RecordMeter {
  #sizes = new Map();
  #maxBytes;
  #refusing = true;
  // In `atomic`: how to take back each write so far, and what waits until the work is kept.
  #undo = null;
  #after = null;
  used = 0;

  get maxBytes() { return this.#maxBytes; }

  constructor(maps, maxBytes) {
    this.#maxBytes = maxBytes;
    for (const map of maps) this.watch(map, true);
  }

  #count(sizes, key, size) {
    this.used += size - (sizes.get(key) ?? 0);
    if (size) sizes.set(key, size); else sizes.delete(key);
  }

  #admit(growth) {
    if (this.#refusing && growth > 0 && this.used + growth > this.#maxBytes) {
      throw new StoreRefusal(413, storageLimitCode, `This instance stores at most ${this.#maxBytes} bytes of resource groups, resources and deployments, and this write does not fit. `
        + 'This is not an Azure limit. Delete something, or store less.');
    }
  }

  /** From now on `atomic` takes back writes to the map, except `clear`. The values of a map that is not `counted` are replaced, not changed. */
  watch(map, counted = false) {
    const sizes = new Map(), { set, setOwned, delete: remove, clear } = map;
    if (counted) this.#sizes.set(map, sizes);
    // Undo uses these and not what is on the map, which others may have wrapped to see writes.
    const written = write => (key, value) => {
      const size = counted ? countedBytes(value) + memoryBytes(key) : 0, existed = map.has(key), previous = map.get(key);
      this.#admit(size - (sizes.get(key) ?? 0));
      const result = write.call(map, key, value);
      this.#count(sizes, key, size);
      this.#undo?.push(() => (existed ? put(key, previous) : drop(key)));
      return result;
    };
    let put = map.set = written(set);
    if (setOwned) put = map.setOwned = written(setOwned);
    const drop = map.delete = key => {
      const previous = map.get(key), existed = remove.call(map, key);
      if (!existed) return false;
      this.#count(sizes, key, 0);
      this.#undo?.push(() => put(key, previous));
      return true;
    };
    map.clear = () => { clear.call(map); for (const key of [...sizes.keys()]) this.#count(sizes, key, 0); };
  }

  /** Runs work that ends before it returns. When the store refuses a part of it, all of it is taken back, also inside other such work that goes on. */
  atomic(work) {
    const outermost = !this.#undo, undo = this.#undo ??= [], after = this.#after ??= [], start = undo.length, waiting = after.length;
    try { return work(); } catch (error) {
      if (error instanceof StoreRefusal) {
        this.unrefused(() => { for (const step of undo.splice(start).reverse()) step(); });
        undo.length = start;
        after.length = waiting;
      }
      throw error;
    } finally {
      if (outermost) {
        this.#undo = this.#after = null;
        for (const step of after) step();
      }
    }
  }

  /** Runs a step now, or in `atomic` when its work has ended, and not at all when that was taken back. */
  onceKept(step) { if (this.#after) this.#after.push(step); else step(); }

  /** Runs work whose writes are counted and never refused. */
  unrefused(work) {
    const before = this.#refusing;
    this.#refusing = false;
    try { return work(); } finally { this.#refusing = before; }
  }

  #stored(record, act) {
    const key = String(record.id).toLowerCase();
    for (const [map, sizes] of this.#sizes) if (map.get(key) === record) act(sizes, key);
  }

  /** Refuses fields that do not fit in a stored record, and lets `atomic` take them back. */
  admit(record, fields) {
    this.#stored(record, (sizes, key) => this.#admit(countedBytes({ ...record, ...fields }) + memoryBytes(key) - sizes.get(key)));
    // An indexed record does not let go of its ID.
    const { id: _id, ...before } = record;
    this.#undo?.push(() => {
      for (const name of Object.keys(record)) if (name !== 'id') delete record[name];
      this.recount(Object.assign(record, before));
    });
  }

  /** Counts a stored record again after a change in place. */
  recount(record) { this.#stored(record, (sizes, key) => this.#count(sizes, key, countedBytes(record) + memoryBytes(key))); }

  /** Sets room aside, or refuses. The returned function gives it back, once. */
  reserve(bytes) {
    this.#admit(bytes);
    this.used += bytes;
    return () => { this.used -= bytes; bytes = 0; };
  }
}
