import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { boundedRegexTest } from '../../core/src/bounded-regex.mjs';
import { createWafEvaluator } from '../../azure-data-plane/src/waf-evaluator.mjs';
import { schemaErrors } from '../../azure-data-plane/src/openai-responses.mjs';

// The hostile pattern is test data, kept in a fixture file and only ever run through the bounded helper.
const { backtracking: { pattern: backtracking, value: hostile } } = JSON.parse(readFileSync(new URL('../fixtures/hostile-patterns.json', import.meta.url), 'utf8'));

test('a bounded pattern matches, misses and rejects bad input', () => {
  assert.equal(boundedRegexTest('^ab+c$', 'i', 'ABBC'), true);
  assert.equal(boundedRegexTest('^ab+c$', 'i', 'abd'), false);
  assert.equal(boundedRegexTest('(', '', 'x'), null);
  assert.equal(boundedRegexTest('a'.repeat(3000), '', 'x'), null);
  assert.equal(boundedRegexTest(undefined, '', 'x'), null);
  assert.equal(boundedRegexTest('^a$', 'invalid', 'a'), null);
});

test('a backtracking pattern stops at the time limit', () => {
  const started = Date.now();
  assert.equal(boundedRegexTest(backtracking, '', hostile, { timeoutMs: 50 }), null);
  assert.ok(Date.now() - started < 2000);
  assert.equal(boundedRegexTest('^a+$', '', 'aaa'), true);
});

test('a WAF regex rule with a backtracking pattern does not hold the process', () => {
  const waf = createWafEvaluator();
  const rule = (name, pattern) => ({
    name, priority: 1, ruleType: 'MatchRule', action: 'Block',
    matchConditions: [{ matchVariables: [{ variableName: 'QueryString' }], operator: 'Regex', matchValues: [pattern] }],
  });
  waf.registerPolicy({ policyName: 'slow', properties: { policySettings: { state: 'Enabled', mode: 'Prevention' }, customRules: [rule('slow', backtracking)] } });
  waf.registerPolicy({ policyName: 'plain', properties: { policySettings: { state: 'Enabled', mode: 'Prevention' }, customRules: [rule('plain', '^q=a+!$')] } });
  const request = { method: 'GET', path: '/', query: `q=${hostile}`, uri: `/?q=${hostile}`, headers: {} };
  const started = Date.now();
  assert.equal(waf.evaluate({ policyName: 'slow', request }).action, 'Allow');
  assert.ok(Date.now() - started < 2000);
  assert.equal(waf.evaluate({ policyName: 'plain', request }).action, 'Block');
});

test('a schema pattern with a backtracking pattern reports a mismatch', () => {
  const started = Date.now();
  assert.equal(schemaErrors({ type: 'string', pattern: backtracking }, hostile).length, 1);
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual(schemaErrors({ type: 'string', pattern: '^a+!$' }, hostile), []);
});
