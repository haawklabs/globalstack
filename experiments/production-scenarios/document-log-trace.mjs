import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Join emitted application records by observed identifiers, never by timing.
// Source text stays private; returned evidence contains hashes and line numbers.
export function verifyDocumentLogTrace({ trace, durableEvidence, sources }) {
  assert.match(trace.correlationId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  assert.match(trace.documentId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  assert.match(trace.sourceSha256, /^[a-f0-9]{64}$/); assert.match(trace.revisionId, /^[a-f0-9]{64}$/);
  assert.equal(durableEvidence.directlyObserved, true); assert.equal(durableEvidence.processingIdentityMatched, true);
  assert.equal(durableEvidence.runtimeStatus, 'Completed'); assert.equal(durableEvidence.documentId, trace.documentId);
  assert.equal(durableEvidence.blobVersion, trace.blobVersion);
  assert.match(durableEvidence.instanceId, /^[a-f0-9]{64}$/);
  assert.ok(Array.isArray(sources) && sources.length >= 3 && sources.length <= 64);
  const events = [];
  for (const source of sources) {
    assert.ok(['ingress', 'worker', 'scanner'].includes(source.component));
    assert.equal(typeof source.text, 'string'); assert.ok(Buffer.byteLength(source.text) <= 16 * 1024 ** 2);
    assert.equal(createHash('sha256').update(source.text).digest('hex'), source.sha256, 'Runtime log source hash differs');
    for (const [index, line] of source.text.split(/\r?\n/).entries()) {
      const start = line.indexOf('{'); if (start < 0) continue;
      let record;
      try { record = JSON.parse(line.slice(start)); }
      catch { assert.ok(!line.includes('"stage"'), 'Malformed structured application log record'); continue; }
      if (typeof record?.Log === 'string') {
        assert.ok(typeof record.TimeStamp === 'string' && Number.isFinite(Date.parse(record.TimeStamp)), 'Malformed console envelope timestamp');
        const nested = record.Log.indexOf('{'); if (nested < 0) continue;
        try { record = JSON.parse(record.Log.slice(nested)); }
        catch { assert.ok(!record.Log.includes('"stage"'), 'Malformed structured console record'); continue; }
      }
      if (record?.correlationId === trace.correlationId && typeof record.stage === 'string') {
        events.push({ component: source.component, sourceSha256: source.sha256, line: index + 1, record });
      }
    }
  }
  const select = (component, stage, matches) => {
    const selected = events.filter(event => event.component === component && event.record.stage === stage && matches(event.record));
    assert.ok(selected.length > 0, `Missing identifier-bound application log hop: ${stage}`);
    return selected.map(({ component, sourceSha256, line, record }) => ({ component, sourceSha256, line, stage: record.stage }));
  };
  const processing = record => record.processingId === durableEvidence.instanceId;
  const hops = {
    upload: select('ingress', 'upload_accepted', record => record.documentId === trace.documentId
      && record.sha256 === trace.sourceSha256 && record.etag?.replace(/^"|"$/g, '') === trace.blobVersion),
    event: select('worker', 'orchestration_started', processing),
    sourceRead: select('worker', 'source_read_completed', processing),
    scan: select('scanner', 'scanner_completed', record => record.contentHash === trace.sourceSha256 && record.status === 'clean'
      && Array.isArray(record.engines) && record.engines.length === 2
      && record.engines.map(engine => engine.engine).sort().join(',') === 'clamav,yara'
      && record.engines.every(engine => engine.status === 'clean')),
    sql: select('worker', 'metadata_committed', record => processing(record) && record.documentId === trace.documentId && record.scanStatus === 'clean'),
    index: select('worker', 'search_and_projection_acknowledged', record => record.documentId === trace.documentId
      && record.revisionId === trace.revisionId && record.operation === 'upload'),
    query: select('ingress', 'query_completed', record => Number.isSafeInteger(record.returned) && record.returned > 0),
  };
  return { succeeded: true, directlyObserved: true, trace, durableInstanceId: durableEvidence.instanceId, hops,
    scope: 'One real source across emitted upload, Event Grid/Durable processing, scan, SQL, index and correlated query records. Not experiment-wide log completeness.' };
}
