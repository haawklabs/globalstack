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

test('a metric alert window given in days covers samples from that many days', () => {
  const metric = { metricName: 'requests', metricNamespace: 'web' }, now = '2026-01-03T00:00:00Z';
  const status = (windowSize, timestamp) => {
    const alert = { id: '/alerts/daily', name: 'daily', properties: { scopes: ['/app'], windowSize,
      criteria: { allOf: [{ ...metric, threshold: 10, operator: 'GreaterThan', timeAggregation: 'Total' }] } } };
    const store = createMetricStore();
    store.registerMetricAlert(alert);
    store.ingestMetric({ ...metric, scope: '/app', timestamp, value: 20 });
    return store.evaluateAlert(alert, { now }).status;
  };
  assert.equal(status('P1D', '2026-01-02T01:00:00Z'), 'Fired');
  assert.equal(status('p1d', '2026-01-02T01:00:00Z'), 'Fired');
  assert.equal(status('P1D', '2026-01-01T23:00:00Z'), 'Resolved');
  assert.equal(status('P1DT12H', '2026-01-01T13:00:00Z'), 'Fired');
  assert.equal(status('P1DT12H', '2026-01-01T11:00:00Z'), 'Resolved');
  assert.equal(status('PT1H', '2026-01-02T22:30:00Z'), 'Resolved');
});
