import test from 'node:test';
import assert from 'node:assert/strict';
import { retainBeforeContainerRemoval } from '../../azure-data-plane/src/native-log-retention.mjs';

test('a never-settling log capture returns a failure so removal can proceed', async () => {
  const started = Date.now();
  const failure = await retainBeforeContainerRemoval(() => new Promise(() => {}), {}, { timeoutMs: 10 });
  assert.match(failure.message, /deadline exhausted/);
  assert.ok(Date.now() - started < 1000);
});

test('a rejected capture remains visible to the caller without throwing before removal', async () => {
  const expected = new Error('Capture unavailable');
  assert.equal(await retainBeforeContainerRemoval(async () => { throw expected; }, {}), expected);
});

test('successful collection is awaited and optional collection has no delay', async () => {
  let captured = false;
  assert.equal(await retainBeforeContainerRemoval(async () => { captured = true; }, {}), undefined);
  assert.equal(captured, true);
  assert.equal(await retainBeforeContainerRemoval(undefined, {}), undefined);
});
