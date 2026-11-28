import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyDocumentEngineEvidence } from './document-engine-evidence.mjs';

const input = { tenantId: 'pilot', documentId: '11111111-1111-4111-8111-111111111111', sha256: 'a'.repeat(64), kind: 'yara' };
function row() { return { document_id: input.documentId, tenant_id: input.tenantId, content_sha256: input.sha256, scan_status: 'DETECTED', revision_id: 'e'.repeat(64), blob_version: 'test-version',
  engine_results: [{ engine: 'yara', status: 'detected', findings: ['PilotDocumentDetection'] }, { engine: 'clamav', status: 'clean', findings: [] }],
  signature_provenance: { versions: { clamav: 'ClamAV test', yara: 'test' }, clamavDatabases: [{ file: 'daily.cvd', sha256: 'b'.repeat(64) }], yaraRulesSha256: 'c'.repeat(64) } }; }
const pool = rows => ({ async query(sql, values) {
  assert.match(sql, /^SELECT /); assert.ok(!/INSERT|UPDATE|DELETE/.test(sql));
  assert.deepEqual(values, [input.documentId, input.tenantId, input.sha256]);
  return { rows };
} });
test('engine evidence binds both completed engines and signature provenance to the document', async () => {
  const result = await verifyDocumentEngineEvidence({ ...input, pool: pool([row()]) });
  assert.equal(result.individualEngineVerified, true);
  assert.equal(result.engines.length, 2);
});
for (const [name, change] of [
  ['wrong tenant', r => { r.tenant_id = 'foreign'; }],
  ['wrong hash', r => { r.content_sha256 = 'd'.repeat(64); }],
  ['missing engine', r => { r.engine_results.pop(); }],
  ['duplicate engine', r => { r.engine_results[1].engine = 'yara'; }],
  ['failed engine', r => { r.engine_results[1].status = 'error'; }],
  ['wrong signature', r => { r.engine_results[0].findings = ['different']; }],
  ['missing provenance', r => { r.signature_provenance = null; }],
  ['invalid signature hash', r => { r.signature_provenance.yaraRulesSha256 = 'bad'; }],
]) test(`engine evidence rejects ${name}`, async () => {
  const value = row(); change(value);
  await assert.rejects(verifyDocumentEngineEvidence({ ...input, pool: pool([value]) }));
});
test('engine evidence rejects absent and duplicate committed records', async () => {
  for (const rows of [[], [row(), row()]]) await assert.rejects(verifyDocumentEngineEvidence({ ...input, pool: pool(rows) }));
});
test('EICAR evidence must identify ClamAV as the detector', async () => {
  for (const name of ['Eicar-Test-Signature', 'Eicar-Test-Signature.UNOFFICIAL', 'Win.Test.EICAR_HDB-1']) {
    const value = row();
    value.engine_results = [{ engine: 'clamav', status: 'detected', findings: [name] }, { engine: 'yara', status: 'clean', findings: [] }];
    const result = await verifyDocumentEngineEvidence({ ...input, kind: 'clamav', pool: pool([value]) });
    assert.equal(result.individualEngineVerified, true, name);
  }
  for (const name of ['Win.Trojan.Agent-1', 'Eicar-Test-Signature.extra', 'xEicar-Test-Signature']) {
    const value = row();
    value.engine_results = [{ engine: 'clamav', status: 'detected', findings: [name] }, { engine: 'yara', status: 'clean', findings: [] }];
    await assert.rejects(verifyDocumentEngineEvidence({ ...input, kind: 'clamav', pool: pool([value]) }), /harmless signature/, name);
  }
});

function cleanRow() {
  const value = row();
  value.scan_status = 'CLEAN';
  value.engine_results = ['clamav', 'yara'].map(engine => ({ engine, status: 'clean', findings: [] }));
  return value;
}
test('clean evidence requires both engine results and the original byte and revision binding', async () => {
  const result = await verifyDocumentEngineEvidence({ ...input, kind: 'clean', revisionId: 'e'.repeat(64), blobVersion: 'test-version', pool: pool([cleanRow()]) });
  assert.ok(result.individualEngineVerified);
  assert.ok(result.engines.every(engine => engine.status === 'clean' && engine.findings.length === 0));
});
for (const [name, change] of [
  ['one detection', value => { value.engine_results[0] = { engine: 'clamav', status: 'detected', findings: ['Eicar-Test-Signature'] }; }],
  ['aggregate detection state', value => { value.scan_status = 'DETECTED'; }],
  ['missing clean engine', value => { value.engine_results.pop(); }],
  ['unbound clean bytes', value => { value.content_sha256 = 'f'.repeat(64); }],
  ['wrong public revision', value => { value.revision_id = 'd'.repeat(64); }],
  ['wrong public Blob version', value => { value.blob_version = 'different'; }],
  ['missing clean signatures', value => { value.signature_provenance = null; }],
]) test(`clean evidence rejects ${name}`, async () => {
  const value = cleanRow(); change(value);
  await assert.rejects(verifyDocumentEngineEvidence({ ...input, kind: 'clean', revisionId: 'e'.repeat(64), blobVersion: 'test-version', pool: pool([value]) }));
});
