import assert from 'node:assert/strict';

// One runtime process owns these queues. Durable ARM lifetimes and multiple
// runtime processes require coordination in the backing database instead.
export function createCosmosItemLifecycle({ itemStore }) {
  const entries = new Map();
  const canonical = id => {
    assert.match(id, /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.DocumentDB\/databaseAccounts\/[^/]+(?:\/sqlDatabases\/[^/]+(?:\/containers\/[^/]+)?)?$/i);
    return id.toLowerCase();
  };
  const scopeFor = id => {
    const match = /^(.*\/databaseAccounts\/[^/]+)\/sqlDatabases\/([^/]+)\/containers\/([^/]+)$/i.exec(id);
    assert.ok(match, 'A Cosmos container resource ID is required');
    return { accountId: match[1], database: match[2], container: match[3] };
  };
  function schedule(entry, operation) {
    const pending = entry.queue.then(operation);
    // The queue tracks actual storage completion, never an HTTP timeout race.
    entry.queue = pending.catch(() => {});
    return pending;
  }
  return {
    registerContainer(id) {
      const key = canonical(id), scope = scopeFor(id), previous = entries.get(key);
      if (previous?.active) return previous;
      const entry = { active: true, scope, queue: previous?.queue ?? Promise.resolve(),
        ready: previous?.deletion ?? previous?.ready ?? Promise.resolve() };
      entries.set(key, entry); return entry;
    },
    capture(id) {
      const entry = entries.get(canonical(id));
      assert.ok(entry?.active, 'The container lifetime is unavailable');
      return entry;
    },
    run(id, captured, operation) {
      const key = canonical(id);
      assert.ok(captured?.active && entries.get(key) === captured, 'The container lifetime changed');
      return schedule(captured, async () => {
        await captured.ready;
        assert.ok(captured.active && entries.get(key) === captured, 'The container lifetime changed while queued');
        return operation();
      });
    },
    invalidateResource(id) {
      const prefix = canonical(id), pending = [];
      for (const [key, entry] of entries) {
        if (!(key === prefix || key.startsWith(prefix + '/'))) continue;
        // Invalidation is synchronous, before any database operation is awaited.
        entry.active = false;
        // A failed operation may be retried for cleanup, but new item operations
        // remain blocked until cleanup succeeds.
        const prior = entry.queue;
        entry.queue = prior.catch(() => {});
        entry.deletion = schedule(entry, () => itemStore.deleteContainer(entry.scope));
        pending.push(entry.deletion);
      }
      return Promise.all(pending);
    },
    async drain() { await Promise.all([...entries.values()].flatMap(entry => [entry.queue, entry.ready, ...(entry.deletion ? [entry.deletion] : [])])); },
  };
}
