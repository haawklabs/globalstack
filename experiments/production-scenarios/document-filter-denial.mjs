import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { documentIdentity } from './document-app/repository.mjs';

function requireAbsent(state) {
  assert.equal(state?.durable?.complete, true, 'Durable enumeration must be complete');
  assert.equal(state.durable.matchingInstances, 0, 'Excluded source started an orchestration');
  assert.equal(state?.sql?.complete, true, 'SQL absence must be directly observed');
  for (const field of ['documents', 'revisions', 'outbox']) {
    assert.equal(state.sql[field], 0, `Excluded source created SQL ${field}`);
  }
  assert.equal(state?.search?.complete, true, 'Raw Search absence must be directly observed');
  assert.equal(state.search.count, 0, 'Excluded source was indexed');
}

// This establishes a bounded absence of document processing. Application
// filtering and owner registration are additional barriers, so it cannot
// attribute the outcome solely to Event Grid subscription filtering.
export async function verifyDocumentFilterDenial({ storageEndpoint, tenantId, workerId,
  readFilter, positiveControl, writeSource, readState, removeSource, deadline,
  sourceNonce = randomUUID(), windowMs = 30000, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), observe = () => {} }) {
  assert.ok(Number.isInteger(windowMs) && windowMs >= 1000 && windowMs <= 60000);
  const remaining = () => { assert.ok(now() < deadline, 'Filter probe deadline exhausted'); return deadline - now(); };
  const endpoint = new URL(storageEndpoint);
  assert.match(tenantId, /^[a-zA-Z0-9_-]{1,80}$/);
  assert.ok(endpoint.protocol === 'https:' && endpoint.pathname === '/' && !endpoint.username && !endpoint.password
    && !endpoint.search && !endpoint.hash);
  assert.match(sourceNonce, /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i);
  const blobName = `${tenantId}/excluded-${sourceNonce}.txt`;
  const blobUrl = `${endpoint.origin}/quarantine/${blobName}`;
  const documentId = documentIdentity(tenantId, blobUrl);
  const bytes = Buffer.from('excludedcontainerprobe must not enter document processing.');
  const source = { container: 'quarantine', blobName, blobUrl, documentId,
    payloadSha256: createHash('sha256').update(bytes).digest('hex') };
  const controls = [], observations = [];
  const control = async phase => {
    remaining();
    const result = await positiveControl({ phase, deadline });
    remaining();
    assert.equal(result?.uploadStatus, 202, 'Landing control upload failed');
    assert.equal(result.scanStatus, 'CLEAN', 'Landing control did not complete processing');
    assert.equal(result.matchingSearchResults, 1, 'Landing control did not reach Search');
    controls.push({ phase, observedAt: now(), result });
    observe({ phase: `control-${phase}`, uploadStatus: result.uploadStatus, scanStatus: result.scanStatus,
      matchingSearchResults: result.matchingSearchResults });
  };
  const observeAbsent = async phase => {
    remaining();
    const state = await readState({ ...source, deadline });
    remaining(); observe({ phase, ...state }); requireAbsent(state);
    observations.push({ phase, observedAt: now(), ...state });
  };
  await control('before');
  const subscription = await readFilter({ deadline }); remaining();
  assert.equal(subscription.status, 200, 'Deployed subscription read failed');
  const properties = subscription.body?.properties;
  assert.equal(properties?.destination?.properties?.resourceId?.toLowerCase(), `${workerId}/functions/documentUploaded`.toLowerCase());
  assert.equal(properties?.filter?.subjectBeginsWith, '/blobServices/default/containers/landing/blobs/');
  assert.equal(properties.filter.isSubjectCaseSensitive, true);
  assert.deepEqual([...properties.filter.includedEventTypes].sort(), ['Microsoft.Storage.BlobCreated', 'Microsoft.Storage.BlobDeleted']);
  await observeAbsent('baseline');
  let writeStarted = false, upload, removal, result, failure;
  try {
    writeStarted = true;
    upload = await writeSource({ ...source, bytes, deadline }); remaining();
    assert.equal(upload.status, 201, 'Excluded Blob PUT did not succeed');
    assert.ok(typeof upload.etag === 'string' && upload.etag.length > 0, 'Excluded source ETag unavailable');
    const windowStartedAt = now(), windowEndedAt = windowStartedAt + windowMs;
    assert.ok(deadline > windowEndedAt, 'Insufficient time for the exclusion window');
    for (;;) {
      await observeAbsent('window');
      if (now() >= windowEndedAt) break;
      await sleep(Math.min(1000, windowEndedAt - now()));
    }
    await control('after');
    await observeAbsent('after-control');
    result = { succeeded: true, claim: 'Outside-container source did not start document processing during the observed window',
      filterLayerAttribution: false, source: { ...source, etag: upload.etag },
      windowStartedAt, minimumWindowMs: windowMs, observedWindowMs: observations.at(-1).observedAt - windowStartedAt,
      deployedFilter: properties.filter, controls, observations };
  } catch (error) { failure = error; }
  finally {
    if (writeStarted && (upload === undefined || upload.status === 201)) {
      try {
        removal = await removeSource({ ...source, etag: upload?.etag, deadline });
        assert.ok([202, 204, 404].includes(removal?.status), 'Excluded source cleanup failed');
      } catch (error) {
        failure = failure ? new AggregateError([failure, error], 'Filter probe and source cleanup failed') : error;
      }
    }
  }
  if (failure) throw failure;
  return { ...result, sourceCleanupStatus: removal.status };
}
