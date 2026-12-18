import assert from 'node:assert/strict';
import test from 'node:test';
import { createLogAnalyticsStore } from '../../azure-data-plane/src/log-analytics-store.mjs';

test('grader log tables preserve timestamps and workspace isolation on repeated restore', () => {
  const logs = createLogAnalyticsStore();
  const write = workspaceName => logs.ingest({ workspaceName, tableName: 'Requests', records: [{ id: 1 }] });
  const read = name => logs.workspace(name).tables.get('Requests');
  for (const workspaceName of ['one', 'two']) logs.registerWorkspace({ workspaceName });
  write('one');
  const timestamp = read('one')[0].TimeGenerated;
  const saved = structuredClone(logs.captureSnapshot());
  for (let i = 0; i < 2; i++) {
    write('one');
    write('two');
    logs.restoreSnapshot(saved);
    assert.equal(read('one')[0].TimeGenerated, timestamp);
    assert.deepEqual(logs.query({ workspaceName: 'ONE', query: 'Requests | count' }).body.tables[0].rows, [[1]]);
    assert.equal(read('two'), undefined);
  }
  logs.unregisterWorkspace({ workspaceName: 'two' });
  write('one');
  assert.throws(() => logs.restoreSnapshot(saved), /workspace/);
  assert.equal(read('one').length, 2);
});
