import assert from 'node:assert/strict';

export async function verifyDocumentBrokenDatabase({ missingDatabase, expectedRole, healthyControl,
  applyDatabase, readDatabaseSetting, readWorker, readDatabase, readMissingDatabase, uploadSource, readEventReceipt, readAbsence,
  deadline, restorationDeadline, windowMs = 30000, now = Date.now,
  sleep = ms => new Promise(done => setTimeout(done, ms)), observe = () => {} }) {
  assert.match(missingDatabase, /^missing_[a-f0-9]{12}$/);
  assert.ok(Number.isFinite(deadline) && Number.isFinite(restorationDeadline) && restorationDeadline > deadline);
  assert.ok(Number.isInteger(windowMs) && windowMs >= 1000 && windowMs <= 60000);
  const remaining = limit => { assert.ok(now() < limit, 'Broken-database deadline exhausted'); return limit - now(); };
  const healthy = async (phase, limit) => {
    remaining(limit); const result = await healthyControl({ phase, deadline: limit }); remaining(limit);
    assert.equal(result.uploadStatus, 202); assert.equal(result.scanStatus, 'CLEAN'); assert.equal(result.matchingSearchResults, 1);
    return result;
  };
  const diagnostic = async (faulted, limit) => {
    for (;;) {
      remaining(limit); const result = await readDatabase({ deadline: limit }); remaining(limit);
      observe({ phase: 'database-diagnostic', faulted, ...result });
      if (faulted && result.status === 502 && result.body?.database === 'unavailable') return result;
      if (!faulted && result.status === 200 && result.body?.database === 'ready') {
        assert.equal(result.body.role, expectedRole); return result;
      }
      assert.ok([200, 404, 502, 503].includes(result.status)); await sleep(Math.min(1000, remaining(limit)));
    }
  };
  const worker = async (previous, limit) => {
    for (;;) {
      remaining(limit); const result = await readWorker({ deadline: limit }); remaining(limit);
      const instance = result.body?.worker?.instanceId;
      if (result.status === 200 && instance && instance !== previous) {
        assert.match(instance, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i); return result.body.worker;
      }
      assert.ok([200, 404, 502, 503].includes(result.status)); await sleep(Math.min(1000, remaining(limit)));
    }
  };
  const apply = async (database, previous, limit) => {
    remaining(limit); const applied = await applyDatabase({ database, deadline: limit }); remaining(limit);
    observe({ phase: 'database-apply', database, result: applied }); assert.equal(applied.succeeded, true);
    const setting = await readDatabaseSetting({ deadline: limit }); remaining(limit);
    assert.equal(setting.database, database); observe({ phase: 'effective-database-setting', ...setting });
    const instance = await worker(previous, limit);
    const result = await diagnostic(database === missingDatabase, limit); return { instance, diagnostic: result };
  };
  const missing = await readMissingDatabase({ database: missingDatabase, deadline }); remaining(deadline);
  assert.equal(missing.absent, true); assert.equal(missing.database, missingDatabase);
  const initial = await worker(undefined, deadline), initialSetting = await readDatabaseSetting({ deadline });
  assert.equal(initialSetting.database, 'documents'); assert.equal(initialSetting.databaseDiagnosticEnabled, true); await diagnostic(false, deadline);
  const baseline = await healthy('before', deadline);
  let changed = false, restored = false, failure, result;
  try {
    changed = true; const faulted = await apply(missingDatabase, initial.instanceId, deadline);
    assert.equal((await readMissingDatabase({ database: missingDatabase, deadline })).absent, true); remaining(deadline);
    const source = await uploadSource({ deadline }); remaining(deadline);
    assert.equal(source.status, 202); assert.match(source.documentId ?? '', /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
    const receipt = await readEventReceipt({ ...source, deadline }); remaining(deadline);
    assert.equal(receipt.directlyObserved, true); assert.equal(receipt.documentId, source.documentId);
    observe({ phase: 'faulted-event-received', receipt });
    const began = now(); assert.ok(deadline > began + windowMs); const observations = [];
    for (;;) {
      remaining(deadline); const state = await readAbsence({ ...source, deadline }); remaining(deadline);
      observe({ phase: 'faulted-database-state', ...state });
      assert.equal(state.durable?.complete, true); assert.equal(state.durable.matchingInstances, 0);
      assert.equal(state.sql?.complete, true);
      for (const key of ['documents', 'revisions', 'outbox']) assert.equal(state.sql[key], 0);
      assert.equal(state.search?.complete, true); assert.equal(state.search.count, 0);
      observations.push({ observedAt: now(), ...state });
      if (now() - began >= windowMs) break;
      await sleep(Math.min(1000, remaining(deadline)));
    }
    const repaired = await apply('documents', faulted.instance.instanceId, restorationDeadline); restored = true;
    const control = await healthy('after', restorationDeadline);
    result = { succeeded: true, directlyObserved: true, baseline, initial, source, faulted, receipt, repaired,
      observedWindowMs: observations.at(-1).observedAt - began, minimumWindowMs: windowMs, observations,
      control, configurationRestored: true, originalSourceOutcomeClaimed: false };
  } catch (error) { failure = error; }
  finally {
    if (changed && !restored) {
      try { await apply('documents', undefined, restorationDeadline); restored = true; }
      catch (error) { failure = Object.assign(new AggregateError([failure, error].filter(Boolean), 'Database fault and restoration failed'),
        { code: 'GLOBALSTACK_DATABASE_RESTORATION_FAILED' }); }
    }
  }
  if (failure) throw failure;
  return result;
}
