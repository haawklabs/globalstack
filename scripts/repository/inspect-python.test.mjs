import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

test('Inspect standard-library tests', () => {
  const result = spawnSync('python3', ['-B', '-E', '-s', '-m', 'unittest', 'discover', '-s', 'tests', '-v'], {
    cwd: new URL('../../integrations/inspect/', import.meta.url),
    env: { PATH: process.env.PATH },
    timeout: 120000,
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  const log = result.stdout + result.stderr;
  assert.equal(result.status, 0, log);
  assert.match(log, /Ran [1-9]\d* tests? in /, log);
});
