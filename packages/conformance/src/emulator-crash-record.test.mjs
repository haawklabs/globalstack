import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const moduleUrl = new URL('../../../apps/emulator/crash.mjs', import.meta.url).href;
const run = body => spawnSync(process.execPath, ['--input-type=module', '-e', `
  import { installCrashRecord } from ${JSON.stringify(moduleUrl)};
  installCrashRecord({ activity: () => ({ chainId: 'c1', head: 'abc', count: 7 }) });
  ${body}
`], { encoding: 'utf8', cwd: fileURLToPath(new URL('.', import.meta.url)) });
const recordOf = stderr => JSON.parse(/^\[globalstack\] crash (.+)$/m.exec(stderr)[1]);

test('an uncaught error leaves a crash record and its own exit code', () => {
  const result = run(`setTimeout(() => { throw new Error('boom'); }, 1);`);
  assert.equal(result.status, 70);
  const record = recordOf(result.stderr);
  assert.equal(record.kind, 'uncaughtException');
  assert.equal(record.message, 'boom');
  assert.deepEqual(record.activity, { chainId: 'c1', head: 'abc', count: 7 });
  assert.ok(!Number.isNaN(Date.parse(record.at)));
});

test('an unhandled rejection leaves a crash record', () => {
  const result = run(`Promise.reject(new Error('later'));`);
  assert.equal(result.status, 70);
  const record = recordOf(result.stderr);
  assert.equal(record.kind, 'unhandledRejection');
  assert.equal(record.message, 'later');
});

test('a normal exit leaves no crash record', () => {
  const result = run('');
  assert.equal(result.status, 0);
  assert.doesNotMatch(result.stderr, /crash/);
});
