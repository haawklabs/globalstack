// Usage: node integrations/inference/azure-ai-evaluation/check.mjs [path to python]
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertScripted, main, withEmulator } from '../harness.mjs';

const file = name => fileURLToPath(new URL(name, import.meta.url));
const python = process.argv[2] ? resolve(process.argv[2]) : 'python3';
const verdictColumns = { f1: 'f1_score_result', groundedness: 'groundedness_result', relevance: 'relevance_result', similarity: 'similarity_result' };

// The filled-in part of each evaluator's prompt, up to the text that follows it.
const judged = ({ question, context, truth }, answer) => [`CONTEXT: ${context}\nRESPONSE: ${answer}\n\n\n# Tasks`, `CONVERSATION_HISTORY: ${question}\nRESPONSE: ${answer}\n\nCONVERSATION_HISTORY is`,
  `question: ${question}\ncorrect answer:${truth}\npredicted answer: ${answer}\n\nYour output must`];
const answers = { 'How long can I ask for a refund?': 'You can ask for a refund within 30 days.', 'When are you open?': 'We are open from Monday to Friday, 9:00 to 17:00.',
  'Do you ship to Norway?': 'Yes, we ship to Norway.', 'When is shipping free?': 'Shipping is free for orders over 20 euros.' };

await main('azure-ai-evaluation', () => withEmulator(file('script.json'), async ({ run, home, endpoint, key }) => {
  const env = { AZURE_OPENAI_ENDPOINT: endpoint, AZURE_OPENAI_API_KEY: key };
  const version = await run(python, ['-c', 'from importlib.metadata import version as v; print("azure-ai-evaluation", v("azure-ai-evaluation"), "openai", v("openai"))'], env);
  assert.equal(version.status, 0, `azure-ai-evaluation or openai is not installed for ${python}:\n${version.output}`);
  console.log(version.output.trim());

  let runs = 0;
  const evaluate = async (data, status) => {
    const output = join(home, `results-${runs += 1}.json`);
    const result = await run(python, [file('suite.py'), file(data), output], env);
    assert.equal(result.status, status, result.output);
    const rows = (await readFile(file(data), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assertScripted(result, rows.flatMap(row => [['support-chat', row.question, row.question === 'Do you ship to Norway?' ? [429, 200] : [200]],
      ...judged(row, answers[row.question]).map(text => ['judge', prompt => prompt.includes(text), [200]])]));
    const report = JSON.parse(await readFile(output, 'utf8'));
    assert.deepEqual(report.rows.map(row => [row['inputs.question'], row['outputs.answer']]), rows.map(({ question }) => [question, answers[question]]));
    return report;
  };
  const verdicts = ({ rows }) => rows.flatMap(row => Object.entries(verdictColumns).map(([name, column]) =>
    ({ question: row['inputs.question'], name, verdict: row[`outputs.${name}.${column}`] })));

  const first = await evaluate('questions.jsonl', 0);
  // Every evaluator judged every question, and only `failed` may not pass.
  const expected = (middle, failed) => ['How long can I ask for a refund?', middle, 'Do you ship to Norway?'].flatMap(question => Object.keys(verdictColumns)
    .map(name => ({ question, name, verdict: question === middle && name === failed ? 'fail' : 'pass' })));
  assert.deepEqual(verdicts(first), expected('When are you open?'));
  const rates = ({ metrics }) => Object.keys(verdictColumns).map(name => metrics[`${name}.binary_aggregate`]);
  assert.deepEqual(rates(first), [1, 1, 1, 1]);
  assert.deepEqual(await evaluate('questions.jsonl', 0), first);
  console.log('questions.jsonl: 12 of 12 verdicts passed, twice with the same results');

  const report = await evaluate('questions-failing.jsonl', 3);
  // Two of three answers are grounded, and the SDK rounds.
  assert.deepEqual(rates(report), [1, 0.67, 1, 1]);
  assert.deepEqual(verdicts(report), expected('When is shipping free?', 'groundedness'));
  console.log('questions-failing.jsonl: only the wrong shipping answer failed, for groundedness');
}));
