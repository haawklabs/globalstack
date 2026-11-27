import assert from 'node:assert/strict';
import test from 'node:test';
import { mapDatabaseError } from '../lib/region-sql.mjs';

test('connection-class errors report the database as unavailable, query errors stay 400', () => {
  for (const code of ['08006', '08001', '57P01', '53300']) {
    const mapped = mapDatabaseError(Object.assign(new Error('connection lost'), { code }));
    assert.deepEqual([mapped.status, mapped.code ?? mapped.error], [503, 'database-unavailable']);
  }
  const query = mapDatabaseError(Object.assign(new Error('division by zero'), { code: '22012' }));
  assert.equal(query.status, 400);
  assert.equal(mapDatabaseError(new Error('socket hang up')).status, 503);
  assert.equal(mapDatabaseError(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })).status, 503);
});
