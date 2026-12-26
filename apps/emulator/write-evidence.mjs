import { policyResourceMaps } from '../../packages/azure-control-plane/src/azure-policy.mjs';

/** The IDs one request wrote and removed, each once and without regard to case, as long as they fit in `bytes` of JSON. */
export function createWriteList(bytes) {
  const seen = { written: new Set(), removed: new Set() }, cut = new Set();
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
      news[list].push(id);
      return true;
    },
    /** What is new since the last call: the IDs of both lists, and in `cut` the names of the lists that lost an ID. */
    take() { const taken = news; news = none(); return taken; },
  };
}

/**
 * Calls `note('written' | 'removed', id)` for every record a resource store and its policy state store or drop from now
 * on. It listens at the maps, so a write counts whichever handler, template or runtime makes it. A write the store
 * takes back is not noted.
 */
export function watchStore(store, tell) {
  const idOf = (key, value) => String(value?.id ?? value?.body?.id ?? key);
  const note = (list, id) => store.onceKept(() => tell(list, id));
  for (const map of [store.resourceGroups, store.resources, store.deployments, store.managementLocks, ...policyResourceMaps(store)]) {
    const { set, setOwned, delete: remove, clear } = map;
    map.set = (key, value) => { set.call(map, key, value); note('written', idOf(key, value)); return map; };
    if (setOwned) map.setOwned = (key, value) => { const result = setOwned.call(map, key, value); note('written', idOf(key, value)); return result; };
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
}
