import { verifyDurableInstanceResponse } from './document-durable-response.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Keep the secret-bearing activity inputs and exception details private. History
// timestamps retain their original field names; they do not alone prove delays.
export function summarizeDocumentDurableHistory(instance, expected) {
  assert.match(expected.processingId, /^[a-f0-9]{64}$/);
  assert.equal(instance.name, 'documentWorkflow'); assert.equal(instance.instanceId, expected.processingId);
  assert.equal(instance.input?.correlationId, expected.processingId);
  assert.equal(instance.input?.rootCorrelationId, expected.uploadKey);
  assert.equal(instance.input?.version, expected.blobVersion);
  assert.ok(['Pending', 'Running', 'Completed', 'Failed', 'Terminated', 'Suspended'].includes(instance.runtimeStatus));
  assert.ok(Array.isArray(instance.historyEvents) && instance.historyEvents.length <= 10000);
  const events = instance.historyEvents.map((event, index) => {
    assert.equal(typeof event.EventType, 'string');
    const value = { index, EventType: event.EventType };
    for (const key of ['Timestamp', 'ScheduledTime', 'FireAt']) {
      if (event[key] !== undefined) {
        assert.ok(Number.isFinite(Date.parse(event[key])), `Invalid ${key} in Durable history`);
        value[key] = event[key];
      }
    }
    if (event.FunctionName !== undefined) {
      assert.match(event.FunctionName, /^[A-Za-z][A-Za-z0-9_]{0,79}$/); value.FunctionName = event.FunctionName;
    }
    return value;
  });
  return { directlyObserved: true, instanceId: instance.instanceId, runtimeStatus: instance.runtimeStatus,
    historySha256: createHash('sha256').update(JSON.stringify(instance)).digest('hex'), events,
    timingBoundsEstablished: false, scope: 'Exact-source Durable history, not a retry timing qualification' };
}

export async function readDocumentDurableHistory({ request, expected, deadline, retainPrivate, now = Date.now }) {
  assert.equal(typeof retainPrivate, 'function', 'Raw Durable history requires a private evidence sink');
  assert.match(expected.processingId, /^[a-f0-9]{64}$/);
  assert.ok(now() < deadline);
  const path = `/runtime/webhooks/durabletask/instances/${expected.processingId}?showInput=true&showHistory=true&showHistoryOutput=false`;
  const response = await request(path, { method: 'GET', timeoutMs: Math.min(15000, deadline - now()), maxResponseBytes: 1024 * 1024 });
  assert.ok(now() < deadline); verifyDurableInstanceResponse(response);
  await retainPrivate({ path, observedAt: new Date(now()).toISOString(), body: response.body });
  return summarizeDocumentDurableHistory(response.body, expected);
}
