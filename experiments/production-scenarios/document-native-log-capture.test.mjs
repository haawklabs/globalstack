import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNativeRuntimeLogCapture } from './document-native-log-capture.mjs';
import { verifyNativeDocumentLogTrace } from './document-native-log-trace.mjs';

const name = `gs-container-app-${'a'.repeat(8)}-${'b'.repeat(4)}-${'c'.repeat(4)}-${'d'.repeat(4)}-${'e'.repeat(12)}`;
const image = `sha256:${'a'.repeat(64)}`, resource = { id: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.App/containerApps/x-scanner' };

const flow = { uploadStatus: 202, matchingSearchResults: 1, fuzzySearchMatched: true, trace: {}, durableEvidence: {} };

async function capture(t, { state = {}, log = {}, label = resource.id.toLowerCase(), logsFail = false } = {}) {
  const directory = join(await mkdtemp(join(tmpdir(), 'gs-logs-')), 'runtime-logs.private');
  t.after(() => rm(join(directory, '..'), { recursive: true, force: true }));
  const calls = [];
  const execute = async (_file, [command]) => {
    calls.push(command);
    if (command === 'logs' && logsFail) throw new Error('logs are not available');
    if (command === 'logs') return { stdout: 'started\n', stderr: 'the reason\n' };
    return { stdout: JSON.stringify([{ Id: 'x', Image: image, Config: { Tty: false, Labels: { 'globalstack.resource-id': label, 'globalstack.managed': 'container-app' } },
      HostConfig: { LogConfig: { Type: 'json-file', Config: { mode: 'blocking' }, ...log } }, State: { Running: false, OOMKilled: false, ExitCode: 1, ...state } }]) };
  };
  const { captures, retainLogs } = createNativeRuntimeLogCapture({ directory, execute });
  await retainLogs({ name, resource, image });
  const files = await readdir(directory).catch(() => []);
  return { directory, captures, calls, kept: files.length ? JSON.parse(await readFile(join(directory, files[0]), 'utf8')) : null };
}

test('the output of a stopped app is complete with the log settings of the runner', async t => {
  const { directory, captures: [result], kept } = await capture(t);
  assert.deepEqual([result.complete, result.failure, kept], [true, undefined, { stdout: 'started\n', stderr: 'the reason\n' }]);
  assert.equal((await stat(join(directory, result.file))).mode & 0o777, 0o600);
});

test('output that may have a gap is kept, and never counts as complete', async t => {
  for (const [options, failure] of [[{ state: { OOMKilled: true, ExitCode: 137 } }, /ran out of memory/],
    [{ log: { Config: { mode: 'blocking', 'max-size': '10m' } } }, /can drop output/], [{ log: { Type: 'local', Config: {} } }, /can drop output/],
    [{ log: { Config: { mode: 'non-blocking' } } }, /can drop output/]]) {
    const { directory, captures, kept } = await capture(t, options);
    assert.equal(captures[0].complete, false);
    assert.match(captures[0].failure, failure);
    assert.equal(kept.stderr, 'the reason\n');
    await assert.rejects(verifyNativeDocumentLogTrace({ directory, captures: [captures[0], captures[0], captures[0]], flow }), /Runtime stream capture failed/);
  }
});

test('nothing is read from a container of someone else, and missing logs are reported', async t => {
  const foreign = await capture(t, { label: '/other' });
  assert.deepEqual([foreign.calls, foreign.kept, foreign.captures[0].complete], [['inspect'], null, false]);
  const missing = await capture(t, { logsFail: true });
  assert.deepEqual([missing.kept, missing.captures[0].complete], [null, false]);
  assert.match(missing.captures[0].failure, /unavailable/);
});
