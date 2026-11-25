import assert from 'node:assert/strict';
import test from 'node:test';
import { safeRunFailure } from './run-failure.mjs';

test('runner failure evidence retains location without subprocess or secret details', () => {
  const error = Object.assign(new TypeError('secret-password'), {
    code: 'ECONNREFUSED', status: 1, spawnargs: ['secret-password'],
    stderr: 'secret-password', cause: Object.assign(new Error('secret-password'), { code: 'EPIPE' }),
  });
  assert.deepEqual(safeRunFailure(error, 'native-database-start'), {
    stage: 'native-database-start', name: 'TypeError', code: 'ECONNREFUSED', exitStatus: 1,
    cause: { name: 'Error', code: 'EPIPE' },
  });
  assert.ok(!JSON.stringify(safeRunFailure(error, 'native-database-start')).includes('secret-password'));
});

test('unbounded or unexpected diagnostic fields are omitted', () => {
  assert.deepEqual(safeRunFailure({ name: 'secret-password', code: 'https://secret', status: 999 }, 'secret/path'),
    { stage: 'unknown', name: 'Error' });
});
