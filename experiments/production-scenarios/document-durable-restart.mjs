import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { verifyDurableInstanceResponse } from './document-durable-response.mjs';
import { summarizeDocumentDurableHistory } from './document-durable-history.mjs';

// A lost restart acknowledgement is not permission to repeat a destructive action.
// Keep this controller for the entire replay attempt, including error handling.
export function createDocumentDurableRestarter({ request, retainPrivate, now = Date.now }) {
  assert.equal(typeof request, 'function'); assert.equal(typeof retainPrivate, 'function');
  const attempted = new Set();
  return async function restart({ expected, deadline }) {
    assert.match(expected.processingId, /^[a-f0-9]{64}$/);
    assert.ok(expected.input && typeof expected.input === 'object' && !Array.isArray(expected.input));
    const remaining = () => {
      const value = deadline - now(); assert.ok(value > 0, 'Durable restart deadline exhausted'); return value;
    };
    assert.ok(!attempted.has(expected.processingId), 'This controller already attempted the instance restart');
    const path = `/runtime/webhooks/durabletask/instances/${expected.processingId}`;
    const response = await request(`${path}?showInput=true&showHistory=true&showHistoryOutput=false`, {
      method: 'GET', timeoutMs: Math.min(15000, remaining()), maxResponseBytes: 1024 ** 2,
    });
    remaining();
    const instance = verifyDurableInstanceResponse(response);
    const history = summarizeDocumentDurableHistory(instance, expected);
    assert.equal(instance.runtimeStatus, 'Failed', 'Only an observed failed document instance may be restarted');
    assert.deepEqual(instance.input, expected.input, 'Restart input must match the independently bound original input');
    await retainPrivate({ observedAt: new Date(now()).toISOString(), phase: 'before-restart', body: instance });
    remaining();
    // Reserve before POST. A timeout, non-202 response, or late response stays uncertain.
    assert.ok(!attempted.has(expected.processingId), 'Concurrent instance restart was already attempted');
    attempted.add(expected.processingId);
    const requestedAt = new Date(now()).toISOString();
    let accepted;
    try {
      accepted = await request(`${path}/restart?restartWithNewInstanceId=false`, {
        method: 'POST', timeoutMs: Math.min(15000, remaining()), maxResponseBytes: 65536,
      });
    } catch (error) {
      // Exception text can include signed management URLs. Retain uncertainty without it.
      await retainPrivate({ observedAt: new Date(now()).toISOString(), phase: 'restart-transport-uncertain',
        instanceId: expected.processingId, requestedAt, outcome: 'indeterminate', retryPermitted: false });
      throw error;
    }
    // Management URLs in the response contain host keys and must remain private.
    await retainPrivate({ observedAt: new Date(now()).toISOString(), phase: 'restart-response', response: accepted });
    remaining(); assert.equal(accepted.status, 202, 'Durable restart was not acknowledged');
    return { accepted: true, completed: false, instanceId: expected.processingId, requestedAt,
      originalHistory: history, originalInputSha256: createHash('sha256').update(JSON.stringify(instance.input)).digest('hex'),
      sameInstanceIdRequested: true, originalInputPreservationRequested: true,
      scope: 'One operator-requested Durable restart. Completion and business recovery require independent observations.' };
  };
}
