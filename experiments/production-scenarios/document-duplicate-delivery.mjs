import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { documentEvent } from './document-app/events.mjs';
import { documentIdentity } from './document-app/repository.mjs';
import { eventReceiptHash, eventSourceHash } from './document-app/event-receipt-identity.mjs';

export async function readDocumentLogicalState({ pool, documentId }) {
  assert.match(documentId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  const result = await pool.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(d)) FROM (SELECT document_id, tenant_id, revision_id,
      blob_version, content_sha256, scan_status FROM scanned_documents WHERE document_id=$1) d) AS documents,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.revision_id) FROM (SELECT revision_id, outcome_hash, source_sequence
      FROM document_revisions WHERE document_id=$1) r) AS revisions,
    (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.event_id) FROM (SELECT event_id::text, revision_id, operation, payload
      FROM document_outbox WHERE document_id=$1) o) AS outbox`, [documentId]);
  assert.equal(result.rows.length, 1);
  const row = result.rows[0];
  for (const name of ['documents', 'revisions', 'outbox']) assert.ok(Array.isArray(row[name]), 'Logical state is incomplete');
  assert.equal(row.documents.length, 1);
  assert.equal(row.documents[0].document_id, documentId);
  assert.equal(row.documents[0].scan_status, 'CLEAN');
  return { complete: true, documentCount: row.documents.length, revisionCount: row.revisions.length,
    outboxCount: row.outbox.length, revisionId: row.documents[0].revision_id,
    blobVersion: row.documents[0].blob_version,
    logicalSha256: createHash('sha256').update(JSON.stringify(row)).digest('hex') };
}

async function duplicateNames(request, prefix, deadline, now) {
  const parser = new XMLParser({ ignoreAttributes: true, parseTagValue: false, isArray: name => name === 'Blob' });
  const names = [], seen = new Set(); let marker = '';
  for (let page = 0; page < 20; page++) {
    assert.ok(now() < deadline, 'Duplicate receipt listing deadline exhausted');
    const query = new URLSearchParams({ restype: 'container', comp: 'list', prefix, maxresults: '1000' });
    if (marker) query.set('marker', marker);
    const response = await request(`/event-diagnostics?${query}`, { method: 'GET', captureBodyText: true,
      maxResponseBytes: 1024 * 1024, timeoutMs: Math.min(15000, deadline - now()) });
    assert.equal(response.status, 200);
    const xml = response.bodyText;
    assert.ok(typeof xml === 'string' && !/<!DOCTYPE|<!ENTITY/i.test(xml));
    assert.equal(XMLValidator.validate(xml), true);
    const root = parser.parse(xml).EnumerationResults;
    assert.ok(root && Object.hasOwn(root, 'Blobs') && typeof root.NextMarker === 'string');
    assert.ok(root.Blobs === '' || (root.Blobs && typeof root.Blobs === 'object'
      && Object.keys(root.Blobs).every(key => key === 'Blob')), 'Duplicate receipt collection malformed');
    const blobs = root.Blobs === '' ? [] : root.Blobs.Blob ?? [];
    assert.ok(Array.isArray(blobs));
    for (const blob of blobs) {
      assert.ok(typeof blob.Name === 'string' && blob.Name.startsWith(prefix)
        && /^[a-f0-9-]{36}\.json$/i.test(blob.Name.slice(prefix.length)));
      names.push(blob.Name);
    }
    marker = root.NextMarker;
    if (!marker) return names;
    assert.ok(!seen.has(marker)); seen.add(marker);
  }
  throw new Error('Duplicate receipt listing incomplete');
}

// Replay a captured service event through the deployed Event Grid trigger.
// This is deliberate operator delivery, not evidence of a service-generated retry.
export async function verifyDocumentDuplicateDelivery({ expected, blobRequest, workerRequest,
  readLogicalState, readDurableEvidence, readRawSearch, deadline, now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const remaining = () => { const value = deadline - now(); assert.ok(value > 0, 'Duplicate probe deadline exhausted'); return value; };
  const eventBlobVersion = expected.eventBlobVersion ?? expected.blobVersion;
  if (expected.eventBlobVersion !== undefined) {
    assert.ok(typeof eventBlobVersion === 'string' && eventBlobVersion.length > 0);
    assert.notEqual(eventBlobVersion, expected.blobVersion, 'Stale replay requires a distinct older source version');
  }
  const sourceSha256 = eventSourceHash({ blobName: expected.blobName, etag: eventBlobVersion });
  const receiptResponse = await blobRequest(`/event-diagnostics/receipts/${sourceSha256}.json`, {
    method: 'GET', timeoutMs: Math.min(15000, remaining()), maxResponseBytes: 65536 });
  assert.equal(receiptResponse.status, 200, 'Original handler receipt unavailable');
  const receipt = receiptResponse.body;
  assert.equal(receipt?.schemaVersion, 1);
  assert.equal(receipt.eventSha256, eventReceiptHash(receipt.event), 'Captured event hash mismatch');
  const parsed = documentEvent(receipt.event, { storageEndpoint: expected.storageEndpoint,
    storageResourceId: expected.storageResourceId, landingContainer: 'landing' });
  assert.ok(parsed && !parsed.deleted);
  assert.equal(parsed.tenant, expected.tenantId);
  assert.equal(parsed.blobName, expected.blobName);
  assert.equal(parsed.version, eventBlobVersion);
  assert.equal(documentIdentity(parsed.tenant, parsed.blobUrl), expected.documentId);
  const before = await readLogicalState({ ...expected, deadline });
  assert.equal(before.complete, true); assert.equal(before.documentCount, 1);
  assert.ok(before.revisionCount >= 1 && before.outboxCount >= 1);
  if (expected.eventBlobVersion !== undefined) assert.ok(before.revisionCount >= 2, 'Stale replay requires a committed newer revision');
  const beforeSearch = await readRawSearch({ ...expected, deadline });
  assert.equal(beforeSearch.succeeded, true); assert.equal(beforeSearch.directlyObserved, true);
  assert.equal(beforeSearch.documentId, expected.documentId); assert.equal(beforeSearch.revisionId, expected.revisionId);
  assert.equal(beforeSearch.absent, false);
  assert.equal(before.revisionId, expected.revisionId); assert.equal(before.blobVersion, expected.blobVersion);
  const prefix = `duplicates/${receipt.eventSha256}/`;
  const previous = new Set(await duplicateNames(blobRequest, prefix, deadline, now));
  remaining();
  const replay = await workerRequest('/runtime/webhooks/EventGrid?functionName=documentUploaded', {
    method: 'POST', headers: { 'content-type': 'application/json', 'aeg-event-type': 'Notification' },
    body: [receipt.event], timeoutMs: Math.min(30000, remaining()), maxResponseBytes: 65536 });
  assert.ok([200, 202].includes(replay.status), 'Deployed Event Grid replay was rejected');
  let execution;
  for (;;) {
    remaining();
    const names = await duplicateNames(blobRequest, prefix, deadline, now);
    for (const name of names.filter(name => !previous.has(name))) {
      const response = await blobRequest(`/event-diagnostics/${name}`, { method: 'GET',
        timeoutMs: Math.min(15000, remaining()), maxResponseBytes: 65536 });
      assert.equal(response.status, 200);
      const candidate = response.body;
      assert.equal(candidate?.eventSha256, receipt.eventSha256);
      assert.equal(candidate.processingId, parsed.correlationId);
      assert.equal(candidate.runtimeStatus, 'Completed');
      assert.equal(name, `${prefix}${candidate.invocationId}.json`);
      assert.notEqual(candidate.invocationId, receipt.invocationId);
      execution = candidate; break;
    }
    if (execution) break;
    await sleep(Math.min(500, remaining()));
  }
  const durable = await readDurableEvidence({ ...expected, blobVersion: eventBlobVersion, deadline });
  assert.equal(durable.directlyObserved, true); assert.equal(durable.runtimeStatus, 'Completed');
  assert.equal(durable.instanceId, parsed.correlationId);
  const after = await readLogicalState({ ...expected, deadline });
  assert.deepEqual(after, before, 'Duplicate delivery changed logical SQL records');
  const search = await readRawSearch({ ...expected, deadline });
  assert.equal(search.succeeded, true); assert.equal(search.directlyObserved, true);
  assert.equal(search.documentId, expected.documentId); assert.equal(search.revisionId, expected.revisionId);
  assert.equal(search.absent, false);
  assert.deepEqual(search.observations.at(-1).rows, beforeSearch.observations.at(-1).rows);
  remaining();
  return { succeeded: true, ...(expected.eventBlobVersion !== undefined ? { staleEventAfterNewerRevision: true, eventBlobVersion, retainedBlobVersion: expected.blobVersion } : {}), deliveryMode: 'operator replay of the unchanged captured event',
    serviceRetryClaimed: false, operatorInvocationUniquelyAttributed: false,
    attributionLimit: 'A matching duplicate invocation occurred during the probe; concurrent service delivery or a delayed receipt cannot be excluded.', eventSha256: receipt.eventSha256, sourceSha256, replayStatus: replay.status,
    executionReceipt: execution, before, after, durable, beforeSearch, search };
}
