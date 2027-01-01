import assert from 'node:assert/strict';
import test from 'node:test';
import { isSecret, secretMatcher } from '../../core/src/local-keys.mjs';

test('only the whole secret is the secret', () => {
  assert.equal(isSecret('a secret', 'a secret'), true);
  for (const presented of ['a secre', 'a secret ', 'A secret', 'another', '', undefined, null]) assert.equal(isSecret(presented, 'a secret'), false, String(presented));
  // Nothing is presented where nothing is set, and no value stands for a missing secret.
  for (const secret of ['', undefined, null]) for (const presented of ['', 'undefined', 'null', undefined, null]) assert.equal(isSecret(presented, secret), false);
});

test('a presented secret is read once for any number of candidates', () => {
  let reads = 0;
  const matches = secretMatcher({ toString() { reads += 1; return 'key 7'; } });
  assert.deepEqual(Array.from({ length: 10 }, (_, index) => `key ${index}`).filter(matches), ['key 7']);
  assert.equal(reads, 1);
});
