import assert from 'node:assert/strict';
import test from 'node:test';
import { armGuid, evaluateArmExpression } from '../../azure-control-plane/src/server-support.mjs';

const evaluate = (expression, extra = {}) => evaluateArmExpression(expression, { __subscriptionId: 's', __resourceGroupName: 'g', ...extra });

// Expected values come from an outputs-only Azure deployment (no resources) run on 2026-11-18.
test('replace, string, json and contains match captured Azure results', () => {
  assert.equal(evaluate("replace('aXbX','X','-')"), 'a-b-');
  assert.equal(evaluate('string(20)'), '20');
  assert.equal(evaluate("string(createObject('a',1,'b',createArray(true(),'x')))"), '{"a":1,"b":[true,"x"]}');
  assert.deepEqual(evaluate("json('{\"a\":0.5}')"), { a: 0.5 });
  assert.throws(() => evaluate("string(json('0.5'))"), /Float/);
  assert.equal(evaluate("contains('/a/{id}','{id}')"), true);
  assert.equal(evaluate('contains(createArray(1,2),2)'), true);
  assert.equal(evaluate("contains(createObject('K',1),'k')"), true);
  assert.equal(evaluate("contains('ABC','b')"), false);
});

test('member access applies to function and index results', () => {
  assert.equal(evaluate("createArray(createObject('name','a'),createObject('name','b'))[1].name"), 'b');
  assert.equal(evaluate("createObject('x',createObject('y','z')).x.y"), 'z');
  assert.equal(evaluate("createObject('Reader','r-1').reader"), 'r-1');
  assert.throws(() => evaluate("createObject('a',1).missing"), /no property/);
});

// Outputs-only Azure subscription deployment, 2026-12-24. No resources or subscription-specific inputs.
test('guid matches Azure for single, multiple and Unicode arguments', () => {
  assert.equal(evaluate("guid('globalstack')"), '25fd31ab-2bf2-540f-af02-b522b5b6de2b');
  assert.equal(evaluate("guid('a','b')"), '2d796349-8c7e-55ec-9624-54ece82ed031');
  assert.equal(evaluate("guid('Café','東京','Reader')"), 'ec2cd0e9-2aef-5396-869c-dfe4ffd2cbf8');
});

test('guid is a deterministic version-5 UUID', () => {
  const value = evaluate("guid('a','b')");
  assert.match(value, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(value, armGuid(['a', 'b']));
  assert.notEqual(value, armGuid(['a', 'c']));
});

test('literal results that start with [ are not evaluated again in the deferred pass', async () => {
  const { evaluateArmValue } = await import('../../azure-control-plane/src/server-support.mjs');
  const context = { __subscriptionId: 's', __resourceGroupName: 'g' };
  const firstPass = evaluateArmValue({ list: "[string(createArray('a','b'))]", nested: "[createArray('[x')]" }, { ...context, __deferResourceReferences: true });
  assert.deepEqual(evaluateArmValue(firstPass, context), { list: '["a","b"]', nested: ['[x'] });
  assert.equal(evaluateArmValue('[[literal]', context), '[literal]');
});

test('empty follows Azure for strings, arrays, objects and null', () => {
  assert.equal(evaluate("empty('')"), true);
  assert.equal(evaluate("empty('a')"), false);
  assert.equal(evaluate('empty(createArray())'), true);
  assert.equal(evaluate("empty(createObject('a', 1))"), false);
  assert.equal(evaluate('empty(null())'), true);
  assert.equal(evaluate("if(empty(''), 'fallback', 'given')"), 'fallback');
});
