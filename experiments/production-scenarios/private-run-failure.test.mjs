import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { retainPrivateRunFailure } from './private-run-failure.mjs';

test('private failure captures bounded nested causes without subprocess properties', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-private-failure-'));
  try {
    const cause = Object.assign(Error('original failure'), { code: 'EPIPE', stderr: 'unretained subprocess output' });
    cause.cause = cause;
    const error = new AggregateError([cause, Object.assign(Error('asynchronous exit'), { code: 7 }), Object.assign(Error('synchronous exit'), { status: 9 })], 'restoration failed', { cause });
    await retainPrivateRunFailure(directory, error, 'database-restoration', 'azure');
    const root = join(directory, 'failures.private'), files = await readdir(root);
    assert.equal(files.length, 1);
    const path = join(root, files[0]), bytes = await readFile(path, 'utf8'), result = JSON.parse(bytes);
    assert.equal((await stat(root)).mode & 0o777, 0o700);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal(result.failure.cause.message, 'original failure');
    assert.equal(result.failure.cause.cause.truncated, true);
    assert.deepEqual([result.failure.errors[1].code, result.failure.errors[2].status], [7, 9]);
    assert.ok(!bytes.includes('unretained subprocess output'));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
