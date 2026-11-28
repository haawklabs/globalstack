import assert from 'node:assert/strict';

const hash = /^[a-f0-9]{64}$/;
// ClamAV names the EICAR test file Win.Test.EICAR_HDB-1 in the vendor database; the regression database calls it
// Eicar-Test-Signature, and ClamAV appends .UNOFFICIAL to any signature from an unsigned database.
const eicarNames = /^(?:Win\.Test\.EICAR_HDB-1|Eicar-Test-Signature)(?:\.UNOFFICIAL)?$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// Observe committed scanner output. This helper never inserts or repairs evidence.
export async function verifyDocumentEngineEvidence({ pool, tenantId, documentId, sha256, kind, revisionId, blobVersion }) {
  assert.match(documentId, uuid);
  assert.match(tenantId, /^[a-zA-Z0-9_-]{1,80}$/);
  assert.match(sha256, hash);
  assert.ok(['yara', 'clamav', 'clean'].includes(kind));
  const result = await pool.query(`SELECT document_id, tenant_id, content_sha256, scan_status,
    engine_results, signature_provenance, revision_id, blob_version FROM scanned_documents
    WHERE document_id=$1 AND tenant_id=$2 AND content_sha256=$3`, [documentId, tenantId, sha256]);
  assert.equal(result.rows.length, 1, 'Exactly one matching committed scan is required');
  const row = result.rows[0];
  assert.equal(row.document_id, documentId);
  assert.equal(row.tenant_id, tenantId);
  assert.equal(row.content_sha256, sha256);
  assert.equal(row.scan_status, kind === 'clean' ? 'CLEAN' : 'DETECTED');
  assert.match(row.revision_id, hash);
  assert.ok(typeof row.blob_version === 'string' && row.blob_version.length > 0 && row.blob_version.length <= 256);
  assert.ok(Array.isArray(row.engine_results));
  assert.deepEqual(row.engine_results.map(item => item.engine).sort(), ['clamav', 'yara']);
  for (const engine of row.engine_results) {
    assert.ok(['clean', 'detected'].includes(engine.status), 'Both engines must finish successfully');
    assert.ok(Array.isArray(engine.findings) && engine.findings.every(value => typeof value === 'string' && value.length <= 512));
    assert.equal(engine.findings.length > 0, engine.status === 'detected');
  }
  if (kind === 'clean') {
    assert.match(revisionId, hash, 'Clean public revision must be recorded');
    assert.ok(typeof blobVersion === 'string' && blobVersion.length > 0, 'Clean public Blob version must be recorded');
    assert.equal(row.revision_id, revisionId, 'SQL revision must match public metadata');
    assert.equal(row.blob_version, blobVersion, 'SQL Blob version must match public metadata');
    for (const engine of row.engine_results) {
      assert.equal(engine.status, 'clean', 'Each engine must independently report clean');
      assert.deepEqual(engine.findings, [], 'Clean engines must have no findings');
    }
  } else {
    const expected = row.engine_results.find(item => item.engine === kind);
    assert.equal(expected.status, 'detected', 'The fixture must be detected by its intended engine');
    assert.ok(expected.findings.some(value => kind === 'yara' ? value === 'PilotDocumentDetection' : eicarNames.test(value)),
      'Expected harmless signature was not reported');
  }
  const provenance = row.signature_provenance;
  assert.ok(provenance && Array.isArray(provenance.clamavDatabases) && provenance.clamavDatabases.length > 0);
  assert.match(provenance.yaraRulesSha256, hash);
  for (const entry of provenance.clamavDatabases) {
    assert.match(entry.file, /^[a-zA-Z0-9_.-]+$/);
    assert.match(entry.sha256, hash);
  }
  for (const engine of ['clamav', 'yara']) {
    assert.ok(typeof provenance.versions?.[engine] === 'string' && provenance.versions[engine].length > 0
      && provenance.versions[engine].length <= 512, 'Engine version evidence is required');
  }
  return { individualEngineVerified: true, observation: 'persisted engine-specific evidence',
    revisionId: row.revision_id, blobVersion: row.blob_version,
    engines: row.engine_results.map(({ engine, status, findings }) => ({ engine, status, findings })),
    provenance: { versions: { clamav: provenance.versions.clamav, yara: provenance.versions.yara },
      clamavDatabases: provenance.clamavDatabases.map(({ file, sha256 }) => ({ file, sha256 })),
      yaraRulesSha256: provenance.yaraRulesSha256 } };
}
