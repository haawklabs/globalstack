import { policyResourceMaps } from '../../packages/azure-control-plane/src/azure-policy.mjs';

const storageLists = ['storageOutsideCostCenter', 'storageOutsideTls'];

/** The IDs one request wrote and removed, each once and without regard to case, as long as they fit in `bytes` of JSON. */
export function createWriteList(bytes) {
  const seen = Object.fromEntries(['written', 'removed', ...storageLists].map(list => [list, new Set()])), cut = new Set();
  const none = () => ({ written: [], removed: [], cut: [] });
  let news = none();
  return {
    /** What the IDs still to come can take. */
    get room() { return bytes; },
    /** Whether there is something new to record: an ID, or that a list lost its first one. */
    add(list, id) {
      const key = id.toLowerCase();
      if (cut.has(list) || seen[list].has(key)) return false;
      const size = Buffer.byteLength(JSON.stringify(id)) + 1;
      if (size > bytes) { cut.add(list); news.cut.push(list); return true; }
      bytes -= size;
      seen[list].add(key);
      (news[list] ??= []).push(id);
      return true;
    },
    /** What is new since the last call: the IDs of both lists, and in `cut` the names of the lists that lost an ID. */
    take() { const taken = news; news = none(); return taken; },
  };
}

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function normalized(value, fold = true) {
  if (Array.isArray(value)) return value.map(item => normalized(item, fold));
  if (value && typeof value === 'object') {
    return { names: Object.entries(value).filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key.toLowerCase(), normalized(item, fold)])
      .sort(([a, left], [b, right]) => compare(a, b) || compare(JSON.stringify(left), JSON.stringify(right))) };
  }
  return fold && typeof value === 'string' ? value.toLowerCase() : value;
}

function storageChanges(store, before, after) {
  const fields = record => {
    const { tags, properties, location, kind, sku, identity, plan, zones } = store.settledResource(record);
    const { minimumTlsVersion, ...settings } = properties ?? {};
    const allTags = normalized(tags ?? {}, false), entries = allTags?.names;
    const otherTags = entries?.filter(([key]) => key !== 'cost-center');
    return {
      common: JSON.stringify(normalized({ location: typeof location === 'string' ? location.replaceAll(' ', '') : location ?? null,
        kind: kind ?? null, sku: sku ?? null, identity: identity ?? null, plan: plan ?? null, zones: zones ?? null, settings })),
      tls: JSON.stringify(normalized(minimumTlsVersion)),
      tags: JSON.stringify(allTags),
      otherTags: JSON.stringify(otherTags && entries.length - otherTags.length <= 1 ? { names: otherTags } : allTags),
    };
  };
  const a = fields(before), b = fields(after);
  return [a.common !== b.common || a.tls !== b.tls || a.otherTags !== b.otherTags,
    a.common !== b.common || a.tags !== b.tags];
}

/**
 * Calls `tell` with the list name and ID for every record a resource store and its policy state store or drop from now
 * on. It listens at the maps, so a write counts whichever handler, template or runtime makes it. A write the store
 * takes back is not noted.
 */
export function watchStore(store, tell, trackStorage = false) {
  const idOf = (key, value) => String(value?.id ?? value?.body?.id ?? key);
  const note = (list, id) => store.onceKept(() => tell(list, id));
  // Record only which boundary changed. Request bodies and setting values stay out of the log.
  const tracked = value => trackStorage && value?.type === 'Microsoft.Storage/storageAccounts';
  const changed = (before, after) => {
    if (before) storageChanges(store, before, after).forEach((outside, index) => {
      if (outside) note(storageLists[index], after.id);
    });
  };
  for (const map of [store.resourceGroups, store.resources, store.deployments, store.managementLocks, ...policyResourceMaps(store)]) {
    const { set, setOwned, delete: remove, clear } = map;
    const put = method => (key, value) => {
      const before = tracked(value) && map.get(key);
      const result = method.call(map, key, value);
      note('written', idOf(key, value));
      changed(before, value);
      return result;
    };
    map.set = put(set);
    if (setOwned) map.setOwned = put(setOwned);
    map.delete = key => {
      const value = map.get(key), existed = remove.call(map, key);
      if (existed) note('removed', idOf(key, value));
      return existed;
    };
    map.clear = () => {
      const ids = [...map].map(([key, value]) => idOf(key, value));
      clear.call(map);
      for (const id of ids) note('removed', id);
    };
  }
  const { touch } = store;
  store.touch = record => { touch.call(store, record); note('written', String(record.id)); };
  if (trackStorage) {
    const { change } = store;
    store.change = (record, fields) => {
      const before = tracked(record) && { ...record };
      change.call(store, record, fields);
      changed(before, record);
    };
  }
}
