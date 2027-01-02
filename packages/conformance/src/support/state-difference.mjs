import { watchStore } from '../../../../apps/emulator/write-evidence.mjs';
import { policyResourceMaps } from '../../../azure-control-plane/src/azure-policy.mjs';

/** Every record of a store as text. Provisioning is compared as ended and without its count of reads, because a read moves both on. */
function snapshot(store) {
  const records = new Map(), now = store.clock.now();
  [store.resources, store.resourceGroups, store.deployments, store.managementLocks, ...policyResourceMaps(store)].forEach((map, index) => {
    for (const [key, record] of map) {
      records.set(`${index} ${key}`, { id: String(record?.id ?? record?.body?.id ?? key).toLowerCase(), text: JSON.stringify(index ? record : store.settledResource(record, now), (name, value) => (name === 'lifecycleState' ? undefined : value)) });
    }
  });
  return records;
}

/**
 * Compares what the grader is told about a store with how the store really changed. Returns a function that runs some
 * work and gives `named`, the IDs the work was said to write and remove, and `missing`, the changes nobody named.
 */
export function stateDifference(store, trackStorage) {
  let named = new Set();
  watchStore(store, (list, id) => named.add(`${list} ${id.toLowerCase()}`), trackStorage);
  return async run => {
    named = new Set();
    const before = snapshot(store), result = await run(), after = snapshot(store);
    const changes = [...[...after].filter(([key, { text }]) => before.get(key)?.text !== text).map(([, { id }]) => `written ${id}`),
      ...[...before].filter(([key]) => !after.has(key)).map(([, { id }]) => `removed ${id}`)];
    return { result, named, missing: changes.filter(change => !named.has(change)) };
  };
}
