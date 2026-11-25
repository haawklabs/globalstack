import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { verifyDocumentLogTrace } from './document-log-trace.mjs';

function fixture() {
  const trace = { correlationId: '11111111-1111-4111-8111-111111111111', documentId: '22222222-2222-4222-8222-222222222222',
    sourceSha256: 'a'.repeat(64), revisionId: 'b'.repeat(64), blobVersion: 'version' };
  const durableEvidence = { directlyObserved: true, processingIdentityMatched: true, runtimeStatus: 'Completed',
    documentId: trace.documentId, blobVersion: trace.blobVersion, instanceId: 'c'.repeat(64) };
  const records = {
    ingress: [{ stage: 'upload_accepted', documentId: trace.documentId, sha256: trace.sourceSha256, etag: '"version"' },
      { stage: 'query_completed', returned: 1 }],
    worker: [{ stage: 'orchestration_started', processingId: durableEvidence.instanceId },
      { stage: 'source_read_completed', processingId: durableEvidence.instanceId },
      { stage: 'metadata_committed', processingId: durableEvidence.instanceId, documentId: trace.documentId, scanStatus: 'clean' },
      { stage: 'search_and_projection_acknowledged', documentId: trace.documentId, revisionId: trace.revisionId, operation: 'upload' }],
    scanner: [{ stage: 'scanner_completed', contentHash: trace.sourceSha256, status: 'clean', engines: [{ engine: 'clamav', status: 'clean' }, { engine: 'yara', status: 'clean' }] }],
  };
  const options = () => ({ trace, durableEvidence, sources: Object.entries(records).map(([component, rows]) => {
    const text = rows.map(record => '2026-11-16T00:00:00Z ' + JSON.stringify({ correlationId: trace.correlationId, ...record })).join('\n');
    return { component, text, sha256: createHash('sha256').update(text).digest('hex') };
  }) });
  return { trace, records, options };
}

test('trace joins actual identifiers and returns source hashes instead of private log text', () => {
  const f = fixture(), result = verifyDocumentLogTrace(f.options());
  assert.equal(result.succeeded, true); assert.equal(Object.keys(result.hops).length, 7);
  assert.ok(!JSON.stringify(result).includes('2026-11-16T00:00:00Z'));
});
for (const fault of ['missing-query', 'wrong-processing', 'wrong-source-hash', 'wrong-revision', 'wrong-correlation', 'missing-engine']) {
  test(`a ${fault} log cannot complete the trace`, () => {
    const f = fixture();
    if (fault === 'missing-query') f.records.ingress.pop();
    if (fault === 'wrong-processing') f.records.worker[2].processingId = 'd'.repeat(64);
    if (fault === 'wrong-source-hash') f.records.scanner[0].contentHash = 'd'.repeat(64);
    if (fault === 'wrong-revision') f.records.worker[3].revisionId = 'd'.repeat(64);
    if (fault === 'wrong-correlation') f.records.scanner[0].correlationId = '33333333-3333-4333-8333-333333333333';
    if (fault === 'missing-engine') f.records.scanner[0].engines.pop();
    assert.throws(() => verifyDocumentLogTrace(f.options()), /Missing identifier-bound/);
  });
}
test('changed input bytes cannot inherit an old source hash', () => {
  const f = fixture(), options = f.options(); options.sources[0].text += '\nchanged';
  assert.throws(() => verifyDocumentLogTrace(options), /source hash differs/);
});


test('Azure console envelopes retain their original line binding while exposing the application record', () => {
  const f = fixture(), options = f.options();
  for (const source of options.sources.filter(item => item.component !== 'worker')) {
    source.text = JSON.stringify({ TimeStamp: '2026-11-16T00:00:00Z', Log: 'Successfully Connected to container' }) + '\n'
      + source.text.split('\n').map(line => JSON.stringify({ TimeStamp: '2026-11-16T00:00:00Z',
      Log: line })).join('\n');
    source.sha256 = createHash('sha256').update(source.text).digest('hex');
  }
  const result = verifyDocumentLogTrace(options);
  assert.equal(result.succeeded, true); assert.equal(result.hops.scan[0].line, 2);
});


test('a malformed structured application payload cannot hide inside a valid console envelope', () => {
  const f = fixture(), options = f.options(), source = options.sources.find(item => item.component === 'scanner');
  source.text = JSON.stringify({ TimeStamp: '2026-11-16T00:00:00Z', Log: '{"stage": broken' });
  source.sha256 = createHash('sha256').update(source.text).digest('hex');
  assert.throws(() => verifyDocumentLogTrace(options), /Malformed structured console/);
});
