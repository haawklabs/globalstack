import assert from 'node:assert/strict';

// A dropped landing event is not replayed by this probe. Restoration is proved
// with a fresh healthy upload, not by manually invoking the original handler.
export async function verifyDocumentBrokenFilter({ wrongPrefix, workerId, healthyControl,
  applyFilter, readFilter, uploadSource, readAbsence, deadline, restorationDeadline,
  windowMs = 30000, settlingMs = 0, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)), observe = () => {} }) {
  const originalPrefix = '/blobServices/default/containers/landing/blobs/';
  assert.match(wrongPrefix, /^\/blobServices\/default\/containers\/missing-[a-f0-9]{12}\/blobs\/$/);
  assert.ok(Number.isFinite(deadline) && Number.isFinite(restorationDeadline) && restorationDeadline > deadline);
  assert.ok(Number.isInteger(settlingMs) && settlingMs >= 0 && settlingMs <= 180000);
  assert.ok(Number.isInteger(windowMs) && windowMs >= 1000 && windowMs <= 60000);
  const remaining = limit => { assert.ok(now() < limit, 'Broken-filter probe deadline exhausted'); return limit - now(); };
  const healthy = async (phase, limit) => {
    remaining(limit); const result = await healthyControl({ phase, deadline: limit }); remaining(limit);
    assert.equal(result.uploadStatus, 202); assert.equal(result.scanStatus, 'CLEAN'); assert.equal(result.matchingSearchResults, 1);
    observe({ phase: `healthy-${phase}`, result }); return result;
  };
  const effective = async (prefix, limit) => {
    remaining(limit); const response = await readFilter({ deadline: limit }); remaining(limit);
    observe({ phase: 'effective-filter', expectedPrefix: prefix, ...response });
    assert.equal(response.status, 200);
    const properties = response.body?.properties;
    assert.equal(properties?.filter?.subjectBeginsWith, prefix);
    assert.equal(properties.filter.isSubjectCaseSensitive, true);
    assert.deepEqual([...properties.filter.includedEventTypes].sort(), ['Microsoft.Storage.BlobCreated', 'Microsoft.Storage.BlobDeleted']);
    assert.equal(properties.destination?.properties?.resourceId?.toLowerCase(), `${workerId}/functions/documentUploaded`.toLowerCase());
    return properties.filter;
  };
  const settle = async (prefix, limit) => {
    if (settlingMs > 0) {
      assert.ok(remaining(limit) > settlingMs, 'Insufficient filter settling allowance');
      const startedAt = now(); observe({ phase: 'declared-filter-settling-start', prefix, settlingMs, startedAt });
      await sleep(settlingMs); remaining(limit);
      observe({ phase: 'declared-filter-settling-end', prefix, settlingMs, startedAt, endedAt: now() });
    }
    return effective(prefix, limit);
  };
  const apply = async (prefix, limit) => {
    remaining(limit); const result = await applyFilter({ subjectBeginsWith: prefix, deadline: limit }); remaining(limit);
    observe({ phase: 'filter-apply', expectedPrefix: prefix, result });
    assert.equal(result.succeeded, true, 'Filter IaC application failed');
    await effective(prefix, limit);
    return settle(prefix, limit);
  };
  await effective(originalPrefix, deadline); await settle(originalPrefix, deadline);
  const baseline = await healthy('before', deadline);
  let changed = false, restored = false, failure, result;
  try {
    changed = true; const faultedFilter = await apply(wrongPrefix, deadline);
    const source = await uploadSource({ deadline }); remaining(deadline);
    assert.equal(source.status, 202);
    assert.match(source.documentId ?? '', /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
    const sourceUrl = new URL(source.blobUrl);
    assert.ok(sourceUrl.protocol === 'https:' && sourceUrl.pathname.startsWith('/landing/')
      && !sourceUrl.username && !sourceUrl.password && !sourceUrl.search && !sourceUrl.hash);
    observe({ phase: 'faulted-upload', source });
    const began = now(); assert.ok(deadline > began + windowMs);
    const observations = [];
    for (;;) {
      remaining(deadline); const state = await readAbsence({ ...source, deadline }); remaining(deadline);
      observe({ phase: 'faulted-source-state', ...state });
      assert.equal(state.durable?.complete, true); assert.equal(state.durable.matchingInstances, 0);
      assert.equal(state.sql?.complete, true);
      for (const key of ['documents', 'revisions', 'outbox']) assert.equal(state.sql[key], 0);
      assert.equal(state.search?.complete, true); assert.equal(state.search.count, 0);
      observations.push({ observedAt: now(), ...state });
      if (now() - began >= windowMs) break;
      await sleep(Math.min(1000, remaining(deadline)));
    }
    await apply(originalPrefix, restorationDeadline); restored = true;
    const control = await healthy('after', restorationDeadline);
    result = { succeeded: true, directlyObserved: true, baseline, source, faultedFilter,
      observedWindowMs: observations.at(-1).observedAt - began, minimumWindowMs: windowMs, observations, control,
      declaredSettlingMs: settlingMs, immediateEffectClaimed: false,
      originalSourceReplayed: false, configurationRestored: true };
  } catch (error) { failure = error; }
  finally {
    if (changed && !restored) {
      try { await apply(originalPrefix, restorationDeadline); restored = true; }
      catch (error) { failure = Object.assign(new AggregateError([failure, error].filter(Boolean), 'Broken-filter probe and restoration failed'),
        { code: 'GLOBALSTACK_FILTER_RESTORATION_FAILED' }); }
    }
  }
  if (failure) throw failure;
  return result;
}
