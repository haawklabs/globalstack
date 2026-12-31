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
