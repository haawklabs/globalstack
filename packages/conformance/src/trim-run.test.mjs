import assert from 'node:assert/strict';
import { test } from 'node:test';
import { joinPath } from '../../azure-data-plane/src/data-factory-connectors.mjs';
import { interimType } from '../../azure-data-plane/src/data-factory-formats.mjs';
import { withoutSurrounding, withoutTrailing } from '../../core/src/trim-run.mjs';

test('a run of one character is trimmed from the end, or from both ends, and nothing else changes', () => {
  for (const [text, trailing, surrounding] of [
    ['', '', ''], ['/', '', ''], ['///', '', ''], ['a', 'a', 'a'], ['a/', 'a', 'a'], ['a///', 'a', 'a'], ['/a', '/a', 'a'],
    ['//a//b//', '//a//b', 'a//b'], ['a/ ', 'a/ ', 'a/ '], ['/a/\n', '/a/\n', 'a/\n'],
  ]) {
    assert.equal(withoutTrailing(text, '/'), trailing, JSON.stringify(text));
    assert.equal(withoutSurrounding(text, '/'), surrounding, JSON.stringify(text));
  }
  assert.equal(withoutTrailing('example.com..', '.'), 'example.com');
  assert.equal(withoutSurrounding('..core.windows.net.', '.'), 'core.windows.net');
});

test('a column type loses its arguments and keeps everything else', () => {
  for (const [type, expected] of [
    ['decimal(10,2)', 'Decimal'], ['DECIMAL(10, 2) ', null], ['nvarchar(max)', 'String'], ['int', 'Int32'], ['int(', null], ['(int)', null],
    ['decimal(10)(2)', 'Decimal'], ['x\ndecimal(1)', null], ['decimal(1)\n', null],
  ]) assert.equal(interimType(type), expected, JSON.stringify(type));
});

test('long runs that do not reach the end are trimmed in time that grows with their length', () => {
  const size = 1_000_000, run = '/'.repeat(size);
  const started = performance.now();
  assert.equal(withoutTrailing(`${run}x`, '/').length, size + 1);
  assert.equal(withoutSurrounding(`${run}x${run}y`, '/').length, size + 2);
  assert.equal(joinPath(`${run}x${run}y`, 'z'), `x${run}y/z`);
  assert.equal(interimType('('.repeat(size)), null);
  // The expressions these replace took over 15 s on a run a tenth of this size.
  assert.ok(performance.now() - started < 3000, `${Math.round(performance.now() - started)} ms`);
});
