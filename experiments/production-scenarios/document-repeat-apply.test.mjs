import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyDocumentRepeatApply } from './document-repeat-apply.mjs';

function fixture() {
  const stages = Array.from({ length: 16 }, (_, index) => `stage${index}`);
  const originalResults = Object.fromEntries(stages.map(stage => [stage, { stable: { type: 'String', value: stage } }]));
  const plan = stages.map(stage => ({ stage, file: stage, parameters: () => ({ runId: { value: 'abc123' } }) }));
  return { plan, originalResults, templates: Object.fromEntries(stages.map(stage => [stage, { resources: [] }])), images: {},
    deadline: Date.now() + 60000,
    readInventory: async () => ({ status: 200, body: { value: stages.map(stage => ({ id: `/subscriptions/test/resourceGroups/group/providers/Example/type/${stage}` })) } }),
    readRetainedDocument: async () => ({ succeeded: true, revisionId: 'unchanged' }),
    apply: async ({ step }) => ({ succeeded: true, status: 200, state: 'Succeeded', outputs: originalResults[step.stage] }),
    healthyControl: async () => ({ uploadStatus: 202, scanStatus: 'CLEAN', matchingSearchResults: 1 }) };
}

test('all frozen stages must repeat and preserve inventory, outputs and committed data', async () => {
  const options = fixture(), seen = [];
  const result = await verifyDocumentRepeatApply({ ...options, observe: event => seen.push(event.stage) });
  assert.equal(result.succeeded, true); assert.deepEqual(seen, options.plan.map(step => step.stage));
});
test('successful deployments cannot hide a changed resource inventory or lost document', async () => {
  for (const kind of ['inventory', 'document']) {
    const options = fixture(); let calls = 0;
    if (kind === 'inventory') {
      const original = options.readInventory;
      options.readInventory = async () => { const response = await original(); if (calls++ > 0) response.body.value.pop(); return response; };
    } else options.readRetainedDocument = async () => ({ succeeded: true, revisionId: calls++ ? 'changed' : 'unchanged' });
    await assert.rejects(verifyDocumentRepeatApply(options), /changed/);
  }
});
test('changed declared outputs stop the repeated apply before the next stage', async () => {
  const options = fixture(); let calls = 0;
  options.apply = async () => { calls++; return { succeeded: true, outputs: {} }; };
  await assert.rejects(verifyDocumentRepeatApply(options), /outputs changed/); assert.equal(calls, 1);
});
test('incomplete inventory and unbounded deadlines are not evidence', async () => {
  const options = fixture();
  await assert.rejects(verifyDocumentRepeatApply({ ...options, deadline: Infinity }));
  await assert.rejects(verifyDocumentRepeatApply({ ...options, readInventory: async () => ({ status: 200, body: { value: [], nextLink: 'more' } }) }));
});
