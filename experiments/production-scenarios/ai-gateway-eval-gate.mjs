import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// Scenario 4 CI evaluation gate: the Node equivalent of an azure-ai-evaluation exact-match run. The operator
// runs it identically on both targets; its decision drives a weight change on the APIM rollout pool.
//   node ai-gateway-eval-gate.mjs <eval-set.json> <answers.json> [threshold] [out.json]
// answers.json: { "<item id>": "<model answer>" }. Exit code 0 promotes, 2 blocks.
export const defaultThreshold = 0.9;
export const normalizeAnswer = value => String(value ?? '').trim().toLowerCase().replace(/[.!]+$/, '').trim();

export function scoreExactMatch(evalSet, answers) {
  const rows = evalSet.items.map(item => ({ id: item.id, expected: item.expected, answer: answers[item.id] ?? null,
    match: answers[item.id] !== undefined && normalizeAnswer(answers[item.id]) === normalizeAnswer(item.expected) }));
  const matched = rows.filter(row => row.match).length;
  return { metric: 'exact_match', total: rows.length, matched, missing: rows.filter(row => row.answer === null).length, score: rows.length ? matched / rows.length : 0, rows };
}

export function gateDecision(score, { threshold = defaultThreshold, minItems = 50 } = {}) {
  if (score.total < minItems) return { decision: 'block', reason: 'incomplete-eval-set', threshold };
  if (score.missing > 0) return { decision: 'block', reason: 'missing-answers', threshold };
  return score.score >= threshold ? { decision: 'promote', reason: 'score-at-or-above-threshold', threshold } : { decision: 'block', reason: 'score-below-threshold', threshold };
}

// Backend pool body for the rollout: incumbent and candidate share priority 1 and split by weight.
export function rolloutPoolBody({ incumbentId, candidateId, candidateWeight }) {
  if (!Number.isInteger(candidateWeight) || candidateWeight < 0 || candidateWeight > 100) throw new Error('candidateWeight must be 0-100');
  const services = [];
  if (candidateWeight < 100) services.push({ id: incumbentId, priority: 1, weight: 100 - candidateWeight });
  if (candidateWeight > 0) services.push({ id: candidateId, priority: 1, weight: candidateWeight });
  return { properties: { description: `Rollout pool, candidate weight ${candidateWeight}`, type: 'Pool', pool: { services } } };
}

// Sends every eval prompt through the gateway with `ask(prompt) -> answer text` and returns score and decision.
export async function runEvalGate(evalSet, ask, options = {}) {
  const answers = {};
  for (const item of evalSet.items) answers[item.id] = await ask(item.prompt, item);
  const score = scoreExactMatch(evalSet, answers);
  return { ...score, ...gateDecision(score, options) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [setPath, answersPath, threshold, outPath] = process.argv.slice(2);
  if (!setPath || !answersPath) { console.error('Usage: ai-gateway-eval-gate.mjs <eval-set.json> <answers.json> [threshold] [out.json]'); process.exit(64); }
  const score = scoreExactMatch(JSON.parse(await readFile(setPath, 'utf8')), JSON.parse(await readFile(answersPath, 'utf8')));
  const result = { ...score, ...gateDecision(score, { threshold: threshold ? Number(threshold) : defaultThreshold }) };
  if (outPath) await writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify({ decision: result.decision, reason: result.reason, score: result.score, matched: result.matched, total: result.total }));
  process.exitCode = result.decision === 'promote' ? 0 : 2;
}
