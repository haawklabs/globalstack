import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Repeat the whole frozen plan. Deployment timestamps may change; logical
// resources, declared outputs and a committed document must remain stable.
export async function verifyDocumentRepeatApply({ plan, templates, images, originalResults,
  readInventory, readRetainedDocument, apply, healthyControl, deadline, observe = () => {}, now = Date.now }) {
  assert.ok(Number.isFinite(deadline) && deadline > now());
  assert.ok(plan.length >= 15 && new Set(plan.map(step => step.stage)).size === plan.length);
  const remaining = () => assert.ok(now() < deadline, 'Repeat deployment deadline exhausted');
  const inventory = async () => {
    remaining(); const response = await readInventory({ deadline }); remaining();
    assert.equal(response.status, 200); assert.ok(!response.body.nextLink && Array.isArray(response.body.value));
    const ids = response.body.value.map(item => {
      assert.ok(typeof item.id === 'string' && item.id.startsWith('/subscriptions/'));
      return item.id.toLowerCase();
    }).sort();
    assert.ok(ids.length >= 5); assert.equal(new Set(ids).size, ids.length);
    return ids;
  };
  const beforeInventory = await inventory();
  const beforeDocument = await readRetainedDocument({ deadline });
  assert.equal(beforeDocument.succeeded, true);
  const repeated = {}, stages = [];
  for (const step of plan) {
    remaining(); const template = templates[step.file]; assert.ok(template);
    const parameters = step.parameters(repeated, images);
    const templateSha256 = createHash('sha256').update(JSON.stringify(template)).digest('hex');
    const outcome = await apply({ step, body: { properties: { mode: 'Incremental', template, parameters } }, templateSha256, deadline });
    remaining(); assert.equal(outcome.succeeded, true, `Repeated ${step.stage} deployment failed`);
    repeated[step.stage] = outcome.outputs;
    assert.deepEqual(outcome.outputs, originalResults[step.stage], `Repeated ${step.stage} outputs changed`);
    const stage = { stage: step.stage, templateSha256, succeeded: true, status: outcome.status, state: outcome.state };
    stages.push(stage); await observe({ phase: 'repeated-stage', ...stage });
  }
  const afterInventory = await inventory(); assert.deepEqual(afterInventory, beforeInventory, 'Repeated apply changed logical resource inventory');
  const afterDocument = await readRetainedDocument({ deadline });
  assert.deepEqual(afterDocument, beforeDocument, 'Repeated apply changed the retained document');
  const control = await healthyControl({ deadline }); remaining();
  assert.equal(control.uploadStatus, 202); assert.equal(control.scanStatus, 'CLEAN'); assert.equal(control.matchingSearchResults, 1);
  return { succeeded: true, directlyObserved: true, behavior: 'same logical resource IDs, declared outputs and retained document; fresh public lifecycle succeeds',
    stages, beforeInventory, afterInventory, beforeDocument, afterDocument, control };
}
