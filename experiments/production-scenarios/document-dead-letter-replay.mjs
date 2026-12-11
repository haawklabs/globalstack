import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import rhea from 'rhea';
import { summarizeDocumentDurableHistory } from './document-durable-history.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function decode(handle) {
  const message = handle.message ?? rhea.message.decode(Buffer.from(handle.encodedAmqp, 'base64'));
  const raw = message.body?.content ?? message.body;
  const body = Buffer.isBuffer(raw) ? JSON.parse(raw.toString()) : raw;
  return { message, body };
}

// Dependency repair precedes this probe. It restarts the original failed instance,
// then settles only the exact failed delivery after independently observing recovery.
export async function verifyDocumentDeadLetterReplay({ outage, tenantId, readDeadLetter, readSource,
  readInstance, restart, readFailureState, readLogicalState, readEngineEvidence, readRawSearch,
  retainPrivate, deadline, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  assert.equal(outage.succeeded, true); assert.equal(outage.engineRestored, true);
  assert.equal(outage.terminalFailureVerified, true, 'Replay requires a terminal failed source before scanner restoration');
  assert.equal(outage.sql.scanStatus, 'UNRESOLVED'); assert.equal(outage.sql.cleanRevisionCount, 0);
  assert.equal(outage.search.absent, true);
  const { source, receipt } = outage;
  assert.equal(receipt.directlyObserved, true); assert.equal(receipt.documentId, source.documentId);
  assert.match(source.sha256, /^[a-f0-9]{64}$/); assert.equal(receipt.blobVersion, source.etag.replace(/^"|"$/g, ''));
  const expected = { processingId: receipt.processingId, uploadKey: source.uploadKey, blobVersion: receipt.blobVersion };
  const remaining = () => { const left = deadline - now(); assert.ok(left > 0, 'Dead-letter replay deadline exhausted'); return left; };
  const held = [];
  let active, originalMessage;
  const acquire = async () => {
    for (let count = 0; count < 16; count++) {
      remaining(); const handle = await readDeadLetter({ deadline });
      if (!handle) return null;
      held.push(handle); remaining();
      const decoded = decode(handle);
      if (decoded.message.message_id === receipt.processingId) {
        held.pop(); return { handle, ...decoded };
      }
    }
    throw Error('Dead-letter replay could not inspect the bounded queue without settling unrelated items');
  };
  const validate = decoded => {
    assert.equal(decoded.message.message_id, receipt.processingId);
    assert.equal(decoded.message.correlation_id, source.uploadKey);
    assert.equal(decoded.message.application_properties.category, 'document_processing');
    assert.equal(decoded.message.application_properties.DeadLetterReason, 'DocumentProcessingFailed');
    assert.equal(decoded.body.reason, 'processing_retries_exhausted');
    const input = decoded.body.event;
    assert.equal(input.correlationId, receipt.processingId); assert.equal(input.rootCorrelationId, source.uploadKey);
    assert.equal(input.blobUrl, source.blobUrl); assert.equal(input.version, receipt.blobVersion);
    assert.equal(input.tenant, tenantId);
    return input;
  };
  try {
    for (;;) {
      const found = await acquire();
      if (found) { active = found.handle; originalMessage = found; break; }
      await sleep(Math.min(1000, remaining()));
    }
    const input = validate(originalMessage), bodySha256 = digest(originalMessage.body);
    const brokerIdentity = originalMessage.handle.brokerMessageId ?? originalMessage.handle.observation?.sequenceNumber;
    assert.ok(['string', 'number'].includes(typeof brokerIdentity) && String(brokerIdentity).length > 0,
      'Stable broker delivery identity is required');
    await retainPrivate({ phase: 'original-dead-letter', observedAt: new Date(now()).toISOString(),
      message: originalMessage.message, bodySha256 });
    const sourceRead = await readSource({ ...source, deadline }); remaining();
    assert.equal(sourceRead.status, 200); assert.equal(sourceRead.bodySha256, source.sha256);
    assert.equal(sourceRead.headers?.etag?.replace(/^"|"$/g, ''), receipt.blobVersion);
    const before = await readInstance({ ...expected, deadline }); remaining();
    const originalHistory = summarizeDocumentDurableHistory(before, expected);
    assert.equal(before.runtimeStatus, 'Failed'); assert.deepEqual(before.input, input);
    assert.ok(!originalHistory.events.some(event => event.EventType === 'TaskCompleted' && event.FunctionName === 'scanAndStore'));
    // Processing may outlast the broker lock. Reacquire and rebind after recovery.
    await active.close(); active = undefined;
    const restartReceipt = await restart({ expected: { ...expected, input }, deadline }); remaining();
    assert.equal(restartReceipt.accepted, true);
    let completed, completedHistory;
    for (;;) {
      completed = await readInstance({ ...expected, deadline }); remaining();
      // Durable can answer a just-restarted instance before it has written any history.
      if (!Array.isArray(completed.historyEvents) && ['Pending', 'Running'].includes(completed.runtimeStatus)) {
        await sleep(Math.min(1000, remaining())); continue;
      }
      completedHistory = summarizeDocumentDurableHistory(completed, expected);
      assert.deepEqual(completed.input, input);
      if (completed.runtimeStatus === 'Completed') break;
      assert.ok(['Pending', 'Running', 'ContinuedAsNew'].includes(completed.runtimeStatus)
        || (completed.runtimeStatus === 'Failed' && completedHistory.historySha256 === originalHistory.historySha256),
      'Replayed instance failed to recover');
      await sleep(Math.min(1000, remaining()));
    }
    assert.notEqual(completedHistory.historySha256, originalHistory.historySha256);
    assert.ok(completedHistory.events.some(event => event.EventType === 'TaskCompleted' && event.FunctionName === 'scanAndStore'));
    await retainPrivate({ phase: 'recovered-instance', observedAt: new Date(now()).toISOString(), body: completed });
    const sql = await readFailureState({ ...source, deadline }); remaining();
    assert.equal(sql.complete, true); assert.equal(sql.documentId, source.documentId);
    assert.equal(sql.scanStatus, 'CLEAN'); assert.equal(sql.cleanRevisionCount, 1); assert.equal(sql.blobVersion, receipt.blobVersion);
    const logical = await readLogicalState({ ...source, deadline }); remaining();
    assert.equal(logical.complete, true); assert.equal(logical.documentCount, 1); assert.equal(logical.blobVersion, receipt.blobVersion);
    const engines = await readEngineEvidence({ ...source, revisionId: logical.revisionId, blobVersion: receipt.blobVersion, deadline }); remaining();
    assert.equal(engines.individualEngineVerified, true); assert.equal(engines.revisionId, logical.revisionId);
    assert.equal(engines.blobVersion, receipt.blobVersion);
    assert.deepEqual(engines.engines.map(item => [item.engine, item.status]).sort(), [['clamav', 'clean'], ['yara', 'clean']]);
    const search = await readRawSearch({ ...source, revisionId: logical.revisionId, deadline }); remaining();
    assert.equal(search.succeeded, true); assert.equal(search.directlyObserved, true);
    assert.equal(search.absent, false); assert.equal(search.documentId, source.documentId); assert.equal(search.revisionId, logical.revisionId);
    const reacquired = await acquire(); assert.ok(reacquired, 'Repaired dead-letter entry disappeared before settlement');
    active = reacquired.handle; validate(reacquired); assert.equal(digest(reacquired.body), bodySha256);
    assert.equal(active.brokerMessageId ?? active.observation?.sequenceNumber, brokerIdentity,
      'Reacquired delivery has a different broker identity');
    const settlement = active.complete ? await active.complete() : await active.settle('complete'); remaining();
    assert.ok(settlement.acknowledged === true || (settlement.commitConfirmed === true && settlement.operation === 'complete'
      && settlement.processExit?.code === 0), 'Broker did not acknowledge completion');
    await active.close(); active = undefined;
    const duplicate = await acquire();
    if (duplicate) { active = duplicate.handle; assert.fail('Completed failed delivery remains in the dead-letter queue'); }
    const after = await readLogicalState({ ...source, deadline }); remaining();
    assert.equal(after.logicalSha256, logical.logicalSha256); assert.equal(after.documentCount, 1);
    return { succeeded: true, directlyObserved: true, documentId: source.documentId, processingId: receipt.processingId,
      sourceSha256: source.sha256, messageBodySha256: bodySha256, originalHistory, completedHistory,
      restart: restartReceipt, sql, logical, engines, search, settlement,
      duplicateReplayRestarted: false, originalInputPreserved: true,
      scope: 'Operator-assisted replay after scanner repair, one clean revision, exact broker delivery acknowledged after independent recovery' };
  } finally {
    const results = await Promise.allSettled([...held, ...(active ? [active] : [])].map(handle => handle.close()));
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Dead-letter replay observer cleanup failed');
  }
}
