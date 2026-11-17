import assert from 'node:assert/strict';
import test from 'node:test';
import { auditFailures } from './check-npm-audit.mjs';

const advisory = (id, severity) => ({ severity, url: `https://github.com/advisories/${id}`, title: id });
const report = (...entries) => ({ vulnerabilities: Object.fromEntries(entries) });
const reviewed = new Map([['GHSA-reviewed', { expires: '2026-12-31', reason: 'test' }]]);
const today = new Date('2026-11-17T00:00:00Z');

test('reviewed advisories and transitive references pass before expiry', () => {
  const result = auditFailures(report(
    ['picomatch', { severity: 'high', via: [advisory('GHSA-reviewed', 'high')] }],
    ['tinyglobby', { severity: 'high', via: ['picomatch'] }],
  ), { reviewed, today });
  assert.deepEqual(result, []);
});

test('unreviewed advisories at or above the level fail', () => {
  const result = auditFailures(report(['pkg', { severity: 'moderate', via: [advisory('GHSA-other', 'moderate')] }]), { reviewed, today });
  assert.deepEqual(result, ['pkg: GHSA-other (moderate)']);
});

test('advisories below the level are ignored', () => {
  const result = auditFailures(report(['pkg', { severity: 'low', via: [advisory('GHSA-other', 'low')] }]), { reviewed, today });
  assert.deepEqual(result, []);
});

test('expired reviews fail again', () => {
  const result = auditFailures(report(['picomatch', { severity: 'high', via: [advisory('GHSA-reviewed', 'high')] }]),
    { reviewed, today: new Date('2027-01-01T00:00:00Z') });
  assert.deepEqual(result, ['picomatch: GHSA-reviewed (high) review expired']);
});

test('a report without vulnerabilities is rejected', () => {
  assert.throws(() => auditFailures({}), /npm audit JSON report/);
});
