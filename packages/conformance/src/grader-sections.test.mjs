import assert from 'node:assert/strict';
import test from 'node:test';
import { deserialize, serialize } from 'node:v8';
import { runtimeSnapshots } from '../../../apps/emulator/runtime-snapshots.mjs';

test('private sections require both hooks and capture only allowlisted data', () => {
  const rows = new Map([['table', [1]]]);
  const service = { captureSnapshot: () => rows, restoreSnapshot: data => data.get('table').push(2) };
  const api = runtimeSnapshots({ logAnalyticsStore: service, other: service, metricStore: { captureSnapshot: () => 1 } });
  assert.deepEqual(api.supported, ['log-analytics-tables']);
  const warnings = [];
  const saved = serialize(api.capture(warnings));
  api.restore(deserialize(saved), warnings);
  assert.deepEqual(deserialize(saved).get('log-analytics-tables'), rows);
  assert.deepEqual(warnings, []);
});

test('loss is reported without exposing payloads in receipts', () => {
  const fail = () => { throw Error('private'); };
  const api = runtimeSnapshots({ metricStore: { captureSnapshot: fail, restoreSnapshot: fail } });
  const warnings = [];
  api.restore(api.capture(warnings), warnings);
  api.restore(new Map([['metric-history', {}], ['other', {}]]), warnings);
  assert.deepEqual(warnings, ['Could not capture metric-history', 'Missing snapshot section metric-history',
    'Could not restore metric-history', 'Unavailable snapshot section other']);
});
