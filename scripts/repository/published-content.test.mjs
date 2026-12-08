import assert from 'node:assert/strict';
import test from 'node:test';
import { findDeniedContent, hashDeniedToken } from './published-content.mjs';

const hashes = new Set([hashDeniedToken('sampleterm'), hashDeniedToken('rg-sample-shared')]);

test('denied terms are found by hash in any case and inside paths', () => {
  assert.equal(findDeniedContent('nothing to see here', { hashes }).length, 0);
  assert.deepEqual(findDeniedContent('Uses SampleTerm today', { hashes }).map(item => item.kind), ['denied term']);
  assert.equal(findDeniedContent('see docs/sampleterm.md', { hashes }).length, 1);
  assert.equal(findDeniedContent('image sampleterm-runtime:1.0', { hashes }).length, 1);
  assert.equal(findDeniedContent('/resourceGroups/RG-SAMPLE-SHARED/providers', { hashes }).length, 1);
  assert.equal(findDeniedContent('sampletermish words', { hashes }).length, 0);
});

test('em dashes are reported wherever they appear', () => {
  assert.deepEqual(findDeniedContent('one\u2014two', { hashes }).map(item => item.kind), ['em dash']);
  assert.equal(findDeniedContent('one - two', { hashes }).length, 0);
});

test('the default list matches nothing in ordinary project text', () => {
  assert.equal(findDeniedContent('GlobalStack runs Azure resource groups such as rg-capture-shared locally.').length, 0);
});
