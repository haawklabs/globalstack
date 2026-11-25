import test from 'node:test';
import assert from 'node:assert/strict';
import { createDocumentDurableRestarter } from './document-durable-restart.mjs';

const processingId = 'a'.repeat(64);
const input = { correlationId: processingId, rootCorrelationId: 'owned-upload', version: 'owned-version',
  blobUrl: 'https://owned.invalid/landing/owned.txt', tenantId: 'owned-tenant' };
const expected = { processingId, uploadKey: input.rootCorrelationId, blobVersion: input.version, input };
const failed = () => ({ name: 'documentWorkflow', instanceId: processingId, input: { ...input }, runtimeStatus: 'Failed',
  historyEvents: [{ EventType: 'TaskFailed', FunctionName: 'scanAndStore', Timestamp: '2026-11-17T00:00:00Z' }] });

function controller({ instance = failed(), post, sink } = {}) {
  const calls = [], captures = [];
  const restart = createDocumentDurableRestarter({ retainPrivate: async value => { captures.push(value); await sink?.(value); },
    request: async (path, options) => {
      calls.push({ path, options });
      if (options.method === 'GET') return { status: 200, body: instance };
      assert.equal(options.method, 'POST'); assert.equal(options.body, undefined);
      assert.equal(path, `/runtime/webhooks/durabletask/instances/${processingId}/restart?restartWithNewInstanceId=false`);
      return post ? post() : { status: 202, body: { statusQueryGetUri: 'private-management-url' } };
    } });
  return { restart, calls, captures };
}
const run = restart => restart({ expected, deadline: Date.now() + 10000 });

test('Durable restart preserves failed history privately and uses original input without sending a body', async () => {
  const { restart, calls, captures } = controller();
  const receipt = await run(restart);
  assert.equal(receipt.accepted, true); assert.equal(receipt.completed, false);
  assert.equal(receipt.instanceId, processingId); assert.equal(receipt.originalHistory.runtimeStatus, 'Failed');
  assert.equal(captures[0].phase, 'before-restart'); assert.equal(captures[1].phase, 'restart-response');
  assert.ok(!JSON.stringify(receipt).includes('private-management-url'));
  await assert.rejects(run(restart), /already attempted/); assert.equal(calls.length, 2);
});

for (const status of ['Running', 'Completed', 'Terminated']) test(`Durable restart refuses ${status} without POST`, async () => {
  const instance = failed(); instance.runtimeStatus = status;
  const { restart, calls } = controller({ instance });
  await assert.rejects(run(restart), /Only an observed failed/); assert.equal(calls.length, 1);
});

test('Durable restart refuses mismatched original source input', async () => {
  const instance = failed(); instance.input.blobUrl += '-other';
  const { restart, calls } = controller({ instance });
  await assert.rejects(run(restart), /independently bound original input/); assert.equal(calls.length, 1);
});

for (const status of [409, 500]) test(`Durable restart does not retry rejected or uncertain HTTP ${status}`, async () => {
  const { restart, calls } = controller({ post: () => ({ status, body: {} }) });
  await assert.rejects(run(restart), /not acknowledged/); await assert.rejects(run(restart), /already attempted/);
  assert.equal(calls.length, 2);
});

test('Durable restart does not retry a lost acknowledgement', async () => {
  const { restart, calls } = controller({ post: () => { throw Error('Synthetic timeout'); } });
  await assert.rejects(run(restart), /Synthetic timeout/); await assert.rejects(run(restart), /already attempted/);
  assert.equal(calls.length, 2);
});

test('Durable restart requires durable retention before modifying the instance', async () => {
  const { restart, calls } = controller({ sink: () => { throw Error('Synthetic evidence write failure'); } });
  await assert.rejects(run(restart), /evidence write failure/); assert.equal(calls.length, 1);
});

test('Durable restart retains rejected responses and transport uncertainty without exception text', async () => {
  const rejected = controller({ post: () => ({ status: 500, body: { detail: 'private-response' } }) });
  await assert.rejects(run(rejected.restart));
  assert.equal(rejected.captures[1].phase, 'restart-response');
  assert.equal(rejected.captures[1].response.status, 500);
  const uncertain = controller({ post: () => { throw Error('private-signed-url'); } });
  await assert.rejects(run(uncertain.restart));
  assert.equal(uncertain.captures[1].phase, 'restart-transport-uncertain');
  assert.equal(uncertain.captures[1].retryPermitted, false);
  assert.ok(!JSON.stringify(uncertain.captures[1]).includes('private-signed-url'));
});
