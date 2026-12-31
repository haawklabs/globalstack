// Only trusted, in-process grader snapshots use these hooks. Never persist
// telemetry or replay inputs in state.json or send them in grader receipts.
const sections = [
  ['log-analytics-tables', 'logAnalyticsStore', 'Log Analytics ingestion tables'],
  ['application-insights', 'appInsightsStore', 'Application Insights telemetry and linked workspace logs'],
  ['metric-history', 'metricStore', 'Metric samples, alert states and recorded invocations'],
  ['event-grid-history', 'eventGridRouter', 'Published Event Grid topic history'],
  ['activity-log', 'managementEvents', 'Azure activity log events'],
  ['deployment-recovery', 'deploymentRecovery', 'Private deployment recovery inputs'],
];

const snapshotName = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Named snapshots, kept in memory. `capture` returns { data, resources, warnings } with `data` a Buffer. `setting` names the variable behind `limit`. */
export function namedSnapshots({ limit, setting = null, maxBytes = Infinity, capture }) {
  const saved = new Map();
  const describe = ([name, { createdAt, resources, data }]) => ({ name, createdAt, resources, sizeBytes: data.length });
  return {
    get size() { return saved.size; },
    get: name => saved.get(name),
    list: () => ({ count: saved.size, limit, value: [...saved].map(describe) }),
    /** Why a request cannot use `name`, or null. */
    refusal(name, { exists }) {
      if (!snapshotName.test(name)) {
        return { status: 400, code: 'InvalidSnapshotName', message: 'A snapshot name is 1 to 63 characters: lower-case letters, digits and hyphens, starting with a letter or digit.' };
      }
      return exists && !saved.has(name) ? { status: 404, code: 'SnapshotNotFound', message: `There is no snapshot named '${name}'.` } : null;
    },
    save(name) {
      const replaced = saved.has(name);
      if (!replaced && saved.size >= limit) {
        return { refused: { status: 409, code: 'SnapshotLimitReached', extra: { limit },
          message: `This instance keeps at most ${limit} snapshots${setting ? ` (${setting})` : ''}. Delete one, or save under an existing name to replace it.` } };
      }
      const { data, resources, warnings = [] } = capture();
      let held = data.length;
      for (const [other, snapshot] of saved) if (other !== name) held += snapshot.data.length;
      if (held > maxBytes) return { refused: { status: 413, code: 'SnapshotsTooLarge', message: `The snapshots of this instance would take ${held} bytes together. The limit is ${maxBytes}.` } };
      saved.set(name, { createdAt: new Date().toISOString(), resources, data, warnings: [...warnings] });
      return { ...describe([name, saved.get(name)]), replaced, warnings };
    },
    delete(name) { saved.delete(name); return { deleted: name, count: saved.size }; },
  };
}

export function runtimeSnapshots(runtime) {
  const active = new Map();
  const missing = [];
  for (const [id, key, label] of sections) {
    const service = runtime[key];
    if (typeof service?.captureSnapshot === 'function' && typeof service.restoreSnapshot === 'function') {
      active.set(id, service);
    } else missing.push(label);
  }
  return {
    missing,
    supported: [...active.keys()],
    capture(warnings) {
      const saved = new Map();
      for (const [id, service] of active) {
        try { saved.set(id, service.captureSnapshot()); }
        catch { warnings.push('Could not capture ' + id); }
      }
      return saved;
    },
    restore(saved, warnings) {
      for (const [id, service] of active) {
        if (!saved.has(id)) {
          warnings.push('Missing snapshot section ' + id);
          continue;
        }
        try { service.restoreSnapshot(saved.get(id)); }
        catch { warnings.push('Could not restore ' + id); }
      }
      for (const id of saved.keys()) if (!active.has(id)) warnings.push('Unavailable snapshot section ' + id);
    },
  };
}
