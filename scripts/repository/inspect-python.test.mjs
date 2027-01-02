import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdirSync } from 'node:fs';
import test from 'node:test';

// One process per file, so that the slowest file sets the time and a failure names its file.
test('Inspect standard-library tests', { concurrency: 3 }, async t => {
  const cwd = new URL('../../integrations/inspect/', import.meta.url);
  const files = readdirSync(new URL('tests/', cwd)).filter(name => /^test_.*\.py$/.test(name));
  assert.ok(files.length > 0);
  let ran = 0;
  await Promise.all(files.map(file => t.test(file, t => new Promise((resolve, reject) => {
    execFile('python3', ['-B', '-E', '-s', '-m', 'unittest', 'discover', '-s', 'tests', '-p', file, '-v'], {
      cwd, env: { PATH: process.env.PATH }, timeout: 120000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      const log = stdout + stderr;
      // Newer Python versions end with status 5 when a file has no tests without the optional framework.
      if (/Ran 0 tests in /.test(log) && /NO TESTS RAN\s*$/.test(log)) t.skip('needs the optional framework');
      else if (error || !/Ran [1-9]\d* tests? in /.test(log)) return reject(new Error(`${error?.message ?? 'no test result'}\n${log}`));
      else ran++;
      resolve();
    });
  }))));
  assert.ok(ran > 0, 'no Python tests ran');
});
