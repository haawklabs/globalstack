import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const lower = value => String(value ?? '').toLowerCase();
function fingerprint(resource) {
  // Tags and provider readback fields do not require replacing the process.
  const canonical = value => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  return createHash('sha256').update(JSON.stringify(canonical(resource))).digest('hex');
}

// The factory is trusted operator configuration, never supplied by ARM. It must
// release partial allocations before rejecting and honor cancellation promptly.
// healthCheck(resource) returns { path, maxFailures } for workloads with a health check path. A running worker is
// probed every intervalMs; maxFailures consecutive non-2xx probes mark it Unhealthy, and a worker that stays
// unhealthy for replaceAfterMs is replaced, as App Service does.
export function createNativeWorkloadLifecycle({ router, provision, accepts, configuration, bind, healthCheck = () => null,
  healthIntervalMs = Number(process.env.GLOBALSTACK_HEALTHCHECK_INTERVAL_MS ?? 60000),
  healthReplaceAfterMs = Number(process.env.GLOBALSTACK_HEALTHCHECK_REPLACE_MS ?? 3600000), now = () => Date.now() }) {
  assert.equal(typeof provision, 'function', 'A native worker provisioner is required');
  const entries = new Map(), staticBindings = new Set(router.nativeWorkers.keys());
  let disposed = false;

  function stopProbe(entry) { clearInterval(entry.probe); entry.probe = null; }
  function startProbe(id, entry, resource, origin) {
    stopProbe(entry);
    const check = healthCheck(resource);
    entry.health = check ? { status: 'Healthy', consecutiveFailures: 0, lastProbeAt: null, lastStatus: null, unhealthySince: null, replacements: entry.health?.replacements ?? 0 } : null;
    if (!check) return;
    const probe = async () => {
      if (entry.state !== 'running' || entry.probing) return;
      entry.probing = true;
      let status = 0;
      try { status = (await fetch(new URL(check.path, origin), { signal: AbortSignal.timeout(Math.min(healthIntervalMs, 60000)), redirect: 'manual' })).status; }
      catch { status = 0; }
      finally { entry.probing = false; }
      const health = entry.health;
      if (!health || entry.state !== 'running') return;
      Object.assign(health, { lastProbeAt: new Date(now()).toISOString(), lastStatus: status });
      if (status >= 200 && status < 300) { Object.assign(health, { status: 'Healthy', consecutiveFailures: 0, unhealthySince: null }); return; }
      health.consecutiveFailures += 1;
      if (health.consecutiveFailures >= check.maxFailures && health.status !== 'Unhealthy') Object.assign(health, { status: 'Unhealthy', unhealthySince: now() });
      if (health.status === 'Unhealthy' && now() - health.unhealthySince >= healthReplaceAfterMs) {
        health.replacements += 1;
        entry.state = 'failed'; entry.error = 'Replaced after failing its health check.';
        reconcile(resource);
      }
    };
    entry.probe = setInterval(probe, healthIntervalMs);
    entry.probe.unref?.();
  }

  function reconcile(resource, remove = false) {
    const id = lower(resource.id);
    if (disposed && !remove) return;
    assert.ok(!staticBindings.has(id), 'Automatic and static worker bindings cannot own the same site');
    let entry = entries.get(id);
    const wanted = !remove && accepts(resource) ? fingerprint(configuration(resource)) : null;
    if (!entry && !wanted) return;
    if (entry?.wanted === wanted && !['failed', 'cleanup-failed'].includes(entry.state)) return;
    if (!entry) { entry = { task: Promise.resolve(), worker: null }; entries.set(id, entry); }
    entry.controller?.abort();
    entry.controller = new AbortController();
    const controller = entry.controller, snapshot = structuredClone(resource);
    entry.wanted = wanted;
    entry.state = wanted ? 'pending' : 'stopping';
    entry.failure = null;
    // Stop forwarding immediately, including during replacement or cancellation.
    router.nativeWorkers.delete(id);
    stopProbe(entry);
    entry.task = entry.task.then(async () => {
      if (entry.worker) {
        try { await entry.worker.dispose(); entry.worker = null; }
        catch { entry.state = 'cleanup-failed'; return; }
      }
      if (controller.signal.aborted) return;
      if (!wanted) { entry.state = 'stopped'; return; }
      entry.state = 'starting';
      let worker;
      try {
        worker = await provision({ resource: snapshot, signal: controller.signal });
        assert.equal(typeof worker?.dispose, 'function', 'Worker cleanup is required');
        const bindings = bind([{ appResourceId: resource.id, origin: worker.origin, masterKeyFile: worker.masterKeyFile }]);
        if (controller.signal.aborted || disposed) {
          await worker.dispose(); worker = null; return;
        }
        const binding = bindings.get(id);
        if (worker.ready !== undefined) { assert.equal(typeof worker.ready, 'function'); binding.ready = worker.ready; }
        if (worker.eventGridFunctions !== undefined) {
          assert.ok(Array.isArray(worker.eventGridFunctions) && worker.eventGridFunctions.length <= 1000
            && worker.eventGridFunctions.every(value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(value)));
          binding.eventGridFunctions = new Set(worker.eventGridFunctions.map(lower));
        }
        entry.worker = worker;
        router.nativeWorkers.set(id, binding);
        entry.state = 'running';
        startProbe(id, entry, snapshot, worker.origin);
      } catch (error) {
        if (!controller.signal.aborted) entry.failure = error;
        if (typeof error.cleanup === 'function') { entry.worker = { dispose: error.cleanup }; entry.state = 'cleanup-failed'; return; }
        if (worker?.dispose) {
          try { await worker.dispose(); }
          catch { entry.worker = worker; entry.state = 'cleanup-failed'; return; }
        }
        if (!controller.signal.aborted) { entry.state = 'failed'; entry.error = String(error?.message ?? error).slice(0, 2000); }
      }
    });
  }
  return {
    sync: resource => reconcile(resource),
    remove: resource => reconcile(resource, true),
    status: id => entries.get(lower(id))?.state ?? 'unmanaged',
    // Last start failure message, for operator diagnostics only.
    error: id => entries.get(lower(id))?.error ?? null,
    // The thrown start failure of the current attempt, with its code and private cause.
    failure: id => entries.get(lower(id))?.failure ?? null,
    // Health check state for a workload with a health check path, or null.
    health: id => { const health = entries.get(lower(id))?.health; return health ? { ...health, unhealthySince: health.unhealthySince ? new Date(health.unhealthySince).toISOString() : null } : null; },
    // Resolves once no start or stop of this workload is in progress, or done() is true.
    async settled(id, done) {
      const task = () => entries.get(lower(id))?.task;
      for (let seen; seen !== task() && !done();) {
        seen = task();
        await seen;
        // A restart stops the worker and starts it again in the same turn.
        if (this.status(id) === 'stopped') await new Promise(resolve => setImmediate(resolve));
      }
    },
    async settle() { await Promise.all([...entries.values()].map(entry => entry.task)); },
    async dispose() {
      disposed = true;
      for (const entry of entries.values()) stopProbe(entry);
      for (const id of entries.keys()) reconcile({ id }, true);
      await this.settle();
      if ([...entries.values()].some(entry => entry.worker)) throw new Error('Native worker cleanup is incomplete');
    },
  };
}
