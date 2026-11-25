import { verifyDurableInstanceResponse } from './document-durable-response.mjs';
import assert from 'node:assert/strict';
import { documentEvent } from './document-app/events.mjs';
import { documentIdentity } from './document-app/repository.mjs';

export async function readDurableHostKey({ request, appId, deadline, now = Date.now }) {
  assert.ok(now() < deadline, 'Durable key retrieval deadline exhausted');
  const response = await request('POST', `${appId}/host/default/listKeys?api-version=2023-12-01`, undefined,
    { timeoutMs: Math.min(30000, deadline - now()), maxResponseBytes: 65536 });
  assert.ok(now() < deadline, 'Durable key retrieval deadline exhausted');
  assert.equal(response.status, 200, 'Functions host keys unavailable');
  const key = response.body?.systemKeys?.durabletask_extension;
  assert.ok(typeof key === 'string' && key.length > 0 && key.length <= 256, 'Durable host key unavailable');
  return key;
}

// Read the deployed Durable extension. Public metadata alone cannot establish
// that this upload started the expected orchestration for the observed version.
export async function verifyDocumentDurableEvidence({ request, expected, deadline,
  now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), maxPages = 20 }) {
  const observations = [];
  const call = async (path, headers = {}) => {
    assert.ok(now() < deadline, 'Durable evidence deadline exhausted');
    const response = await request(path, { method: 'GET', headers,
      timeoutMs: Math.min(15000, deadline - now()), maxResponseBytes: 1024 * 1024 });
    assert.ok(now() < deadline, 'Durable evidence deadline exhausted');
    if (path.includes('/instances/')) verifyDurableInstanceResponse(response);
    else assert.equal(response.status, 200, 'Durable instance listing failed');
    return response;
  };
  let selected;
  for (;;) {
    const candidates = [], seen = new Set();
    let marker = '', complete = false;
    for (let page = 0; page < maxPages; page++) {
      const response = await call('/runtime/webhooks/durabletask/instances?showInput=true&top=100',
        marker ? { 'x-ms-continuation-token': marker } : {});
      assert.ok(Array.isArray(response.body), 'Durable instance listing malformed');
      for (const item of response.body) {
        if (item?.input?.rootCorrelationId === expected.uploadKey
          && item.input.version === expected.blobVersion) candidates.push(item);
      }
      marker = response.headers?.['x-ms-continuation-token'] ?? '';
      assert.equal(typeof marker, 'string', 'Durable continuation token malformed');
      if (!marker) { complete = true; break; }
      assert.ok(!seen.has(marker), 'Durable continuation token repeated');
      seen.add(marker);
    }
    assert.ok(complete, 'Durable instance listing incomplete');
    assert.ok(candidates.length <= 1, 'Multiple matching Durable instances observed');
    if (candidates.length === 1) { selected = candidates[0]; break; }
    assert.ok(now() < deadline, 'Matching Durable instance not observed');
    await sleep(Math.min(500, deadline - now()));
  }
  assert.match(selected.instanceId ?? '', /^[a-f0-9]{64}$/);
  for (;;) {
    const response = await call(`/runtime/webhooks/durabletask/instances/${selected.instanceId}?showInput=true&showHistory=true`);
    const instance = response.body, input = instance?.input;
    assert.equal(instance?.name, 'documentWorkflow', 'Unexpected Durable workflow');
    assert.equal(instance.instanceId, selected.instanceId);
    assert.ok(input && typeof input === 'object', 'Durable instance input unavailable');
    assert.equal(input.rootCorrelationId, expected.uploadKey, 'Durable upload correlation mismatch');
    assert.equal(input.tenant, expected.tenantId);
    assert.equal(input.version, expected.blobVersion, 'Durable blob version mismatch');
    assert.equal(input.deleted, false);
    assert.equal(documentIdentity(input.tenant, input.blobUrl), expected.documentId);
    const derived = documentEvent({ id: input.eventId, topic: expected.storageResourceId,
      eventType: 'Microsoft.Storage.BlobCreated',
      subject: `/blobServices/default/containers/landing/blobs/${encodeURIComponent(input.blobName)}`,
      data: { url: input.blobUrl, eTag: input.version, sequencer: input.sequence } },
    { storageEndpoint: expected.storageEndpoint, storageResourceId: expected.storageResourceId, landingContainer: 'landing' });
    assert.ok(derived, 'Durable instance source mismatch');
    assert.equal(input.blobName, derived.blobName);
    assert.equal(input.container, derived.container);
    assert.equal(input.etag, derived.etag);
    assert.equal(input.correlationId, derived.correlationId, 'Durable processing identity mismatch');
    assert.equal(instance.instanceId, derived.correlationId, 'Durable instance identity mismatch');
    observations.push({ runtimeStatus: instance.runtimeStatus });
    assert.ok(['Pending', 'Running', 'Completed'].includes(instance.runtimeStatus), 'Durable instance did not complete successfully');
    if (instance.runtimeStatus === 'Completed') return { directlyObserved: true, workflow: instance.name,
      instanceId: instance.instanceId, documentId: expected.documentId, blobVersion: expected.blobVersion,
      uploadCorrelationMatched: true, processingIdentityMatched: true, runtimeStatus: instance.runtimeStatus, observations };
    await sleep(Math.min(500, deadline - now()));
  }
}
