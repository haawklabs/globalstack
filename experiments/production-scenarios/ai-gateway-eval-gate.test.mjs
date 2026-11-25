import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { gateDecision, normalizeAnswer, rolloutPoolBody, runEvalGate, scoreExactMatch } from './ai-gateway-eval-gate.mjs';
import { buildEvalSet, buildPrompts } from './ai-gateway-app/generate-fixtures.mjs';

const evalSet = JSON.parse(readFileSync(new URL('./ai-gateway-app/data/eval-set.json', import.meta.url), 'utf8'));

it('committed fixtures match the generator', () => {
  assert.deepEqual(evalSet, buildEvalSet());
  const prompts = JSON.parse(readFileSync(new URL('./ai-gateway-app/data/prompts.json', import.meta.url), 'utf8'));
  assert.deepEqual(prompts, buildPrompts());
  assert.equal(prompts.prompts.length, 300);
  assert.equal(evalSet.items.length, 50);
  assert.ok(evalSet.items.every(item => item.expected !== item.wrong));
});

it('normalizes answers before exact match', () => {
  assert.equal(normalizeAnswer(' 42. '), '42');
  assert.equal(normalizeAnswer('Paris!'), 'paris');
});

it('blocks the deterministic failing candidate and promotes a correct one', async () => {
  const bad = await runEvalGate(evalSet, async (_, item) => item.wrong);
  assert.equal(bad.score, 0);
  assert.equal(bad.decision, 'block');
  const good = await runEvalGate(evalSet, async (_, item) => `${item.expected}.`);
  assert.equal(good.score, 1);
  assert.equal(good.decision, 'promote');
});

it('blocks below threshold and on missing answers', () => {
  const answers = Object.fromEntries(evalSet.items.map((item, i) => [item.id, i < 44 ? item.expected : 'no']));
  const score = scoreExactMatch(evalSet, answers);
  assert.equal(score.matched, 44);
  assert.equal(gateDecision(score).decision, 'block');
  assert.equal(gateDecision(score, { threshold: 0.88 }).decision, 'promote');
  delete answers['eval-01'];
  assert.equal(gateDecision(scoreExactMatch(evalSet, answers), { threshold: 0 }).reason, 'missing-answers');
  assert.equal(gateDecision({ total: 3, missing: 0, score: 1 }).reason, 'incomplete-eval-set');
});

it('builds rollout pool weights', () => {
  const ids = { incumbentId: '/backends/chat-primary', candidateId: '/backends/candidate' };
  assert.deepEqual(rolloutPoolBody({ ...ids, candidateWeight: 10 }).properties.pool.services, [{ id: ids.incumbentId, priority: 1, weight: 90 }, { id: ids.candidateId, priority: 1, weight: 10 }]);
  assert.deepEqual(rolloutPoolBody({ ...ids, candidateWeight: 0 }).properties.pool.services, [{ id: ids.incumbentId, priority: 1, weight: 100 }]);
  assert.deepEqual(rolloutPoolBody({ ...ids, candidateWeight: 100 }).properties.pool.services, [{ id: ids.candidateId, priority: 1, weight: 100 }]);
  assert.throws(() => rolloutPoolBody({ ...ids, candidateWeight: 101 }));
});
