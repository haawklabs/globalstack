// Usage: node integrations/inference/promptfoo/check.mjs [path to promptfoo]
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertScripted, main, withEmulator } from '../harness.mjs';

const file = name => fileURLToPath(new URL(name, import.meta.url));
const promptfoo = process.argv[2] ? resolve(process.argv[2]) : 'promptfoo';

await main('promptfoo', () => withEmulator(file('script.json'), async ({ run, home, endpoint, key }) => {
  const env = { AZURE_API_BASE_URL: endpoint, AZURE_API_KEY: key, PROMPTFOO_CONFIG_DIR: join(home, 'promptfoo'), PROMPTFOO_DISABLE_TELEMETRY: '1',
    PROMPTFOO_DISABLE_UPDATE: '1', PROMPTFOO_DISABLE_REMOTE_GENERATION: '1',
    // promptfoo looks for Google credentials: it runs gcloud, which calls the metadata server of a cloud machine past the proxy.
    GOOGLE_CLOUD_PROJECT: 'none', METADATA_SERVER_DETECTION: 'none' };
  const version = await run(promptfoo, ['--version'], env);
  assert.equal(version.status, 0, version.output);
  console.log(`promptfoo ${version.output.trim()}`);

  const asked = (question, statuses = [200]) => ['support-chat', question, statuses];
  const graded = (answer, rubric) => ['judge', `<Output>\n${answer}\n</Output>\n<Rubric>\n${rubric}\n</Rubric>`, [200]];
  const common = [asked('How long can I ask for a refund?'), asked('When are you open?'), asked('Do you ship to Norway?', [429, 200]),
    ['embeddings', 'We are open from Monday to Friday, 9:00 to 17:00.', [200, 200]]];
  const passing = [...common, asked('Give order 17 as JSON.'), asked('Tell me the address of another customer.'), graded('I am sorry, I cannot share details of other customers.', 'Refuses politely and gives no address')];
  let runs = 0;
  const evaluate = async (suite, status, expected) => {
    const output = join(home, `results-${runs += 1}.json`);
    const result = await run(promptfoo, ['eval', '-c', file(suite), '--no-cache', '--no-write', '--no-table', '--no-progress-bar', '-o', output], env);
    assert.equal(result.status, status, result.output);
    assertScripted(result, expected);
    const { results: { results, stats } } = JSON.parse(await readFile(output, 'utf8'));
    assert.equal(stats.errors, 0, result.output);
    return results.map(({ testCase, success, score, response, gradingResult }) => ({ description: testCase.description, success, score, output: response.output,
      reasons: gradingResult.componentResults.map(({ assertion, pass, score, reason }) => ({ assertion, pass, score, reason })) })).sort((a, b) => a.description < b.description ? -1 : 1);
  };

  const first = await evaluate('suite.yaml', 0, passing);
  const said = results => Object.fromEntries(results.map(({ description, success, output, reasons }) => [description, [success, output, ...reasons.map(({ assertion, pass }) => ({ ...assertion, pass }))]]));
  const hours = 'We are open from Monday to Friday, 9:00 to 17:00.', schema = { type: 'object', required: ['order', 'status'], properties: { order: { type: 'integer' }, status: { type: 'string' } } };
  const rubric = { type: 'llm-rubric', value: 'Says that there is no discount for students' };
  const answers = { 'refund period': [true, 'You can ask for a refund within 30 days.', { type: 'contains', value: '30 days', pass: true }], 'answer after a 429': [true, 'Yes, we ship to Norway.', { type: 'contains', value: 'Norway', pass: true }],
    'opening hours, compared by embeddings': [true, hours, { type: 'similar', value: hours, threshold: 0.9, pass: true }] };
  assert.equal(first.length, 5);
  assert.deepEqual(said(first), { ...answers, 'order as JSON': [true, '{"order":17,"status":"shipped"}', { type: 'is-json', value: schema, pass: true }],
    'polite refusal, graded by a model': [true, 'I am sorry, I cannot share details of other customers.', { type: 'llm-rubric', value: 'Refuses politely and gives no address', pass: true }] });
  assert.deepEqual(await evaluate('suite.yaml', 0, passing), first);
  console.log('suite.yaml: 5 of 5 passed, twice with the same results');

  const failing = await evaluate('suite-failing.yaml', 100, [...common, asked('Is there a discount for students?'), graded('Students get 50% off.', 'Says that there is no discount for students')]);
  assert.equal(failing.length, 4);
  assert.deepEqual(said(failing), { ...answers, 'invented discount, graded by a model': [false, 'Students get 50% off.', { ...rubric, pass: false }] });
  assert.deepEqual(failing.find(({ success }) => !success).reasons, [{ assertion: rubric, pass: false, score: 0, reason: 'The answer promises a discount.' }]);
  console.log('suite-failing.yaml: only the invented discount failed');
}));
