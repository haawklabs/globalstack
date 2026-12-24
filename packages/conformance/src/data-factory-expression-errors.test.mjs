import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateString, ExpressionError } from '../../azure-data-plane/src/data-factory-expressions.mjs';

const run = text => evaluateString(text, {});
const invalidTemplate = pattern => error => error instanceof ExpressionError && error.code === 'InvalidTemplate' && pattern.test(error.message);

test('collection and URI functions report bad arguments as template errors', () => {
  assert.throws(() => run("@uriComponentToString('%E0%A4%A')"), invalidTemplate(/'uriComponentToString'.*cannot be decoded/));
  assert.throws(() => run('@skip(5, 1)'), invalidTemplate(/'skip' expects its first parameter to be an array or a string.*'Integer'/));
  assert.throws(() => run('@take(null, 1)'), invalidTemplate(/'take' expects its first parameter to be an array or a string.*'Null'/));
  assert.throws(() => run("@skip(json('{\"a\":1}'), 1)"), invalidTemplate(/'skip'.*'Object'/));
  assert.throws(() => run('@intersection()'), invalidTemplate(/'intersection' expects its parameters to be all arrays or all objects/));
  assert.throws(() => run("@intersection(json('{\"a\":1}'), null)"), invalidTemplate(/'intersection'/));
  assert.throws(() => run("@intersection(createArray(1), json('{\"a\":1}'))"), invalidTemplate(/'intersection'/));
  assert.throws(() => run('@take(5, 1)'), invalidTemplate(/'take' expects its first parameter to be an array or a string.*'Integer'/));
});

test('collection and URI functions keep working on valid arguments', () => {
  assert.equal(run("@uriComponentToString('a%20b%2Fc')"), 'a b/c');
  assert.deepEqual(run('@skip(createArray(1, 2, 3), 1)'), [2, 3]);
  assert.deepEqual(run('@take(createArray(1, 2, 3), 2)'), [1, 2]);
  assert.equal(run("@take('abcdef', 3)"), 'abc');
  assert.equal(run("@skip('abcdef', 3)"), 'def');
  assert.deepEqual(run('@intersection(createArray(1, 2, 3), createArray(2, 3, 4))'), [2, 3]);
  assert.deepEqual(run("@intersection(json('{\"a\":1,\"b\":2}'), json('{\"a\":1,\"b\":3}'))"), { a: 1 });
});
