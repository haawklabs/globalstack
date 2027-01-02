import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdirSync } from 'node:fs';
import test from 'node:test';

// One process per file, so that the slowest file sets the time and a failure names its file.
test('Inspect standard-library tests', { concurrency: 3 }, async t => {
  const cwd = new URL('../../integrations/inspect/', import.meta.url);
  const files = readdirSync(new URL('tests/', cwd)).filter(name => /^test.*\.py$/.test(name));
  assert.ok(files.length > 0);
  let ran = 0;
  await Promise.all(files.map(file => t.test(file, () => new Promise((resolve, reject) => {
    execFile('python3', ['-B', '-E', '-s', '-m', 'unittest', 'discover', '-s', 'tests', '-p', file, '-v'], {
      cwd, env: { PATH: process.env.PATH }, timeout: 120000, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      // Without the optional framework this file only has to load. Newer Python versions then end with status 5.
      const empty = file === 'test_repair_matrix_inspect.py' && (!error || error.code === 5) && /^Ran 0 tests in .*\n\n(OK|NO TESTS RAN)\s*$/m.test(stderr);
      const passed = !error && /^Ran [1-9]\d* tests? in .*\n\nOK\b/m.test(stderr);
      ran += passed;
      if (empty || passed) resolve();
      else reject(new Error(`${error?.message ?? 'no successful test result'}\n${stdout}${stderr}`));
    });
  }))));
  assert.ok(ran > 0);
});
