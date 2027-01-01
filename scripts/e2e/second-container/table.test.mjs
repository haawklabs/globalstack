import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clients, report, row } from './table.mjs';

const rows = Object.entries(clients).map(([id, { versions }]) => ({ id, versions, status: 'pass' }));
test('all fifteen distinct pinned versions pass', () => assert.equal(report(rows, true).passed, true));
test('missing, duplicate, mismatched and not-run rows fail', () => {
  const [first, ...rest] = rows;
  for (const bad of [rest, [...rest, first, first], [...rest, { ...first, versions: ['wrong'] }],
    [...rest, { ...first, status: 'not run' }]]) assert.equal(report(bad, true).passed, false);
  assert.equal(report(rows, false).results.find(r => r.id === 'ans').status, 'fail');
});
test('success needs the reported pin and the final assertion', () => {
  const version = 'version: azure-cli 2.92.0\n';
  const completed = 'rehearsal: completed\n';
  assert.equal(row('arm', 'success', version + completed).status, 'pass');
  assert.equal(row('arm', 'success', version).status, 'fail');
  assert.equal(row('arm', 'success', version.replace('2.92.0', '2.0.0') + completed).status, 'fail');
  assert.equal(row('arm', 'failure', version + completed).status, 'fail');
  assert.equal(row('arm', 'skipped', '').status, 'not run');
});
