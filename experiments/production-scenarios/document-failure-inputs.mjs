import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export async function loadDocumentFailureFixtures() {
  const raw = await readFile(new URL('./fixtures/document-failures/fixtures.json', import.meta.url));
  const manifest = JSON.parse(raw);
  assert.deepEqual(manifest.fixtures.map(item => item.name), ['empty.txt', 'malformed.pdf', 'encrypted.pdf']);
  for (const item of manifest.fixtures) {
    assert.equal(createHash('sha256').update(Buffer.from(item.base64, 'base64')).digest('hex'), item.sha256);
  }
  return { manifestSha256: createHash('sha256').update(raw).digest('hex'), fixtures: manifest.fixtures };
}

// Observe application failures and backend absence. No scanner result, SQL row
// or Search document is inserted or repaired by this probe.
export async function verifyDocumentFailureInputs({ fixtures, uploadKeys, request, readFailureState, readRawSearch,
  deadline, minimumWindowMs = 30000, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  assert.equal(fixtures.length, 3); assert.equal(uploadKeys.length, 3);
  assert.equal(new Set(uploadKeys).size, 3);
  assert.ok(minimumWindowMs >= 30000);
  const remaining = () => { const ms = deadline - now(); assert.ok(ms > 0, 'Failure input deadline exhausted'); return ms; };
  const outcomes = [];
  for (let i = 0; i < fixtures.length; i++) {
    const fixture = fixtures[i], bytes = Buffer.from(fixture.base64, 'base64');
    const accepted = await request('/documents', { method: 'POST', body: bytes, timeoutMs: Math.min(30000, remaining()),
      headers: { 'content-type': fixture.mediaType, 'x-document-name': fixture.name, 'idempotency-key': uploadKeys[i] } });
    remaining();
    if (fixture.expectedOutcome === 'rejected') {
      assert.equal(bytes.length, 0); assert.equal(accepted.status, 413);
      assert.equal(accepted.body?.error, 'file_size_out_of_range');
      outcomes.push({ name: fixture.name, succeeded: true, status: accepted.status, outcome: 'rejected', sha256: fixture.sha256 });
      continue;
    }
    assert.equal(accepted.status, 202); assert.equal(accepted.body.sha256, fixture.sha256);
    assert.match(accepted.body.documentId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
    assert.ok(typeof accepted.body.etag === 'string' && accepted.body.etag.length > 0);
    const documentId = accepted.body.documentId, blobVersion = accepted.body.etag.replace(/^"|"$/g, '');
    const observations = []; let unresolvedAt;
    for (;;) {
      const response = await request(`/documents/${documentId}`, { method: 'GET', timeoutMs: Math.min(15000, remaining()) });
      remaining(); assert.equal(response.status, 200); assert.equal(response.body.documentId, documentId);
      assert.ok(['PENDING', 'UNRESOLVED'].includes(response.body.scan_status), 'Failure input became a resolved document');
      observations.push({ at: now(), scanStatus: response.body.scan_status, blobVersion: response.body.blob_version });
      if (response.body.scan_status === 'UNRESOLVED') {
        assert.equal(response.body.blob_version, blobVersion);
        unresolvedAt ??= now();
        if (now() - unresolvedAt >= minimumWindowMs) break;
      }
      await sleep(Math.min(1000, remaining()));
    }
    const sql = await readFailureState({ documentId, blobVersion, deadline }); remaining();
    assert.equal(sql.complete, true); assert.equal(sql.documentId, documentId); assert.equal(sql.scanStatus, 'UNRESOLVED');
    assert.equal(sql.blobVersion, blobVersion); assert.equal(sql.extractedTextBytes, 0);
    assert.equal(sql.cleanRevisionCount, 0); assert.equal(sql.uploadOutboxCount, 0);
    const search = await readRawSearch({ documentId, absent: true, deadline }); remaining();
    assert.equal(search.succeeded, true); assert.equal(search.directlyObserved, true);
    assert.equal(search.absent, true); assert.equal(search.documentId, documentId);
    outcomes.push({ name: fixture.name, succeeded: true, status: accepted.status, outcome: 'unresolved',
      sha256: fixture.sha256, documentId, blobVersion, observedWindowMs: now() - unresolvedAt, observations, sql, search });
  }
  return { succeeded: true, workflowTerminalStateClaimed: false, scannerFailureReasonClaimed: false,
    scope: 'Explicit empty-input rejection and observed unresolved malformed/encrypted inputs with no clean revision or Search publication', outcomes };
}

export async function readDocumentFailureState({ pool, documentId, tenantId }) {
  const result = await pool.query(`SELECT d.document_id, d.scan_status, d.blob_version,
    coalesce(octet_length(d.extracted_text),0)::integer AS extracted_text_bytes,
    (SELECT count(*)::integer FROM document_revisions r WHERE r.document_id=d.document_id
      AND r.outcome->>'status'='clean') AS clean_revision_count,
    (SELECT count(*)::integer FROM document_outbox o WHERE o.document_id=d.document_id
      AND o.operation='upload') AS upload_outbox_count
    FROM scanned_documents d WHERE d.document_id=$1 AND d.tenant_id=$2`, [documentId, tenantId]);
  assert.equal(result.rows.length, 1);
  const row = result.rows[0];
  return { complete: true, documentId: row.document_id, scanStatus: row.scan_status, blobVersion: row.blob_version,
    extractedTextBytes: row.extracted_text_bytes, cleanRevisionCount: row.clean_revision_count, uploadOutboxCount: row.upload_outbox_count };
}
