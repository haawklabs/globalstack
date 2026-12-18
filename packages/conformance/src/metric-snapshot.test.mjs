import assert from 'node:assert/strict';
import test from 'node:test';
import { createMetricStore } from '../../azure-data-plane/src/metric-store.mjs';

test('restoring a fired alert preserves its window without duplicating actions', () => {
  const metric = { metricName: 'requests', metricNamespace: 'web' };
  const alert = { id: '/alerts/high', name: 'high', properties: { scopes: ['/app'], windowSize: 'PT5M',
    actions: [{ actionGroupId: '/groups/notify' }],
    criteria: { allOf: [{ ...metric, threshold: 10, operator: 'GreaterThan', timeAggregation: 'Total' }] } } };
  const source = createMetricStore();
  source.registerMetricAlert(alert);
  const now = '2026-01-01T00:00:00Z';
  source.ingestMetric({ ...metric, scope: '/app', timestamp: now, value: 20 });
  assert.equal(source.evaluateAlert(alert, { now }).status, 'Fired');
  const saved = structuredClone(source.captureSnapshot());
  const target = createMetricStore();
  assert.throws(() => target.restoreSnapshot(saved), /snapshot/);
  target.registerMetricAlert(alert);
  for (let i = 0; i < 2; i++) {
    target.restoreSnapshot(saved);
    assert.deepEqual(target.getAlertState(alert), source.getAlertState(alert));
    assert.equal(target.evaluateAlert(alert, { now }).status, 'Fired');
    assert.equal(target.listActionInvocations().length, 1);
    assert.equal(target.evaluateAlert(alert, { now: '2026-01-01T00:06:00Z' }).status, 'Resolved');
    target.ingestMetric({ ...metric, scope: '/app', timestamp: now, value: 30 });
    assert.equal(target.listSamples({ ...metric, scope: '/app' }).length, 2);
  }
});
