import assert from 'node:assert/strict';
import { readDocumentLogicalState } from './document-duplicate-delivery.mjs';
import { verifyDocumentEngineEvidence } from './document-engine-evidence.mjs';

export async function readDocumentPublicationState({ pool, tenantId, upload }) {
  const documentId = upload.body.documentId;
  assert.match(documentId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  const result = await pool.query(`SELECT d.scan_status, d.revision_id, d.blob_version,
    (SELECT count(*)::integer FROM document_outbox o WHERE o.document_id=d.document_id
      AND o.revision_id=d.revision_id AND o.delivery_state='pending') AS pending_count,
    (SELECT count(*)::integer FROM document_outbox o WHERE o.document_id=d.document_id
      AND o.revision_id=d.revision_id AND o.delivery_state='delivered') AS delivered_count,
    (SELECT coalesce(sum(o.attempts),0)::integer FROM document_outbox o WHERE o.document_id=d.document_id
      AND o.revision_id=d.revision_id AND o.delivery_state='pending') AS failed_delivery_attempts
    FROM scanned_documents d WHERE d.document_id=$1 AND d.tenant_id=$2`, [documentId, tenantId]);
  assert.ok(result.rows.length <= 1);
  const row = result.rows[0];
  if (!row) return { complete: true, documentId, scanStatus: 'ABSENT', pendingCount: 0, deliveredCount: 0, failedDeliveryAttempts: 0 };
  for (const field of ['pending_count', 'delivered_count', 'failed_delivery_attempts']) {
    assert.ok(Number.isSafeInteger(row[field]) && row[field] >= 0);
  }
  const state = { complete: true, documentId, scanStatus: row.scan_status, blobVersion: row.blob_version,
    pendingCount: row.pending_count, deliveredCount: row.delivered_count, failedDeliveryAttempts: row.failed_delivery_attempts };
  if (row.scan_status === 'CLEAN') {
    state.logical = await readDocumentLogicalState({ pool, documentId });
    state.engineEvidence = await verifyDocumentEngineEvidence({ pool, tenantId, documentId, kind: 'clean',
      sha256: upload.body.sha256, revisionId: row.revision_id, blobVersion: upload.body.etag.replace(/^"|"$/g, '') });
  }
  return state;
}
