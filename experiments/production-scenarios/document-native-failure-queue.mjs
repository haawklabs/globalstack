import assert from 'node:assert/strict';
import rhea from 'rhea';
import { randomUUID } from 'node:crypto';
import { readDocumentWorkerEventReceipt } from './document-worker-event-receipt.mjs';
import { observeNativeWorkerImage } from './document-native-image-observation.mjs';

// The only stimulus is an ordinary API upload. Operator reads cannot publish or
// settle application failures, change scanner outcomes, or repair application state.
export async function verifyDocumentFailureQueue({ fixture, request, environment, scope, config,
  workerImage, storageToken, readRawSearch, deadline, retainPrivate, target = 'globalstack',
  observeWorker = observeNativeWorkerImage, uploadKey = randomUUID() }) {
  const remaining = () => { const value = deadline - Date.now(); assert.ok(value > 0, 'Failure queue deadline exhausted'); return value; };
  assert.ok(['azure', 'globalstack'].includes(target));
  if (target === 'globalstack') assert.equal(environment.serviceBusBackendReport?.startupCompleted, true);
  const uploadStartedAt = Date.now();
  const messageReadObservations = [];
  const accepted = await request('/documents', { method: 'POST', timeoutMs: Math.min(30000, remaining()),
    body: Buffer.from(fixture.base64, 'base64'), headers: { 'content-type': fixture.mediaType,
      'x-document-name': fixture.name, 'idempotency-key': uploadKey } });
  assert.equal(accepted.status, 202); assert.equal(accepted.body.sha256, fixture.sha256);
  const source = { documentId: accepted.body.documentId, etag: accepted.body.etag, uploadStartedAt,
    blobUrl: `https://${scope.w.service}docs.blob.core.windows.net/landing/${config.tenantId}/${config.allowedPrincipalId}/${uploadKey}/${fixture.name}` };
  const receipt = await readDocumentWorkerEventReceipt({ source, tenantId: config.tenantId,
    storageEndpoint: `https://${scope.w.service}docs.blob.core.windows.net`, storageResourceId: scope.d.account,
    deadline, request: async (path, options) => environment.readDiagnosticBlob(path, { ...options, token: await storageToken() }) });
  let handle, observation, workerEvents;
  try {
    while (!handle) {
      remaining();
      observation = await observeWorker({ resourceId: scope.w.app, expectedImage: workerImage, deadline,
        retainPrivate: async capture => {
          await retainPrivate(capture);
          const logs = JSON.parse(capture.content);
          workerEvents = (logs.stdout + '\n' + logs.stderr).split('\n').flatMap(line => {
            const start = line.indexOf('{'); if (start < 0) return [];
            try { return [JSON.parse(line.slice(start))]; } catch { return []; }
          });
        } });
      if (workerEvents.some(event => event.stage === 'failure_dead_lettered' && event.correlationId === uploadKey)) {
        try { handle = await environment.readServiceBusDeadLetter({ deadline }); }
        catch (error) {
          if (target !== 'azure' || !['UnauthorizedAccess', 'ServiceUnavailable', 'ServiceTimeout'].includes(error.code)) throw error;
          messageReadObservations.push({ at: new Date().toISOString(), code: error.code, succeeded: false });
        }
      }
      if (!handle) await new Promise(done => setTimeout(done, Math.min(2000, remaining())));
    }
    const message = handle.message ?? rhea.message.decode(Buffer.from(handle.encodedAmqp, 'base64'));
    const raw = message.body?.content ?? message.body;
    const body = Buffer.isBuffer(raw) ? JSON.parse(raw.toString()) : raw;
    assert.equal(body.reason, 'processing_retries_exhausted');
    assert.equal(body.event.blobUrl, source.blobUrl);
    assert.equal(body.event.etag, source.etag.replace(/^"|"$/g, ''));
    assert.equal(body.event.correlationId, receipt.processingId);
    assert.equal(body.event.rootCorrelationId, uploadKey);
    assert.equal(message.message_id, receipt.processingId); assert.equal(message.correlation_id, uploadKey);
    assert.equal(message.application_properties.category, 'document_processing');
    assert.equal(message.application_properties.DeadLetterReason, 'DocumentProcessingFailed');
    assert.equal(message.application_properties.DeadLetterErrorDescription,
      'Processing retries exhausted; inspect the correlated orchestration before replay.');
    assert.ok(workerEvents.some(event => event.stage === 'failure_queue_sent'
      && event.processingId === receipt.processingId && event.correlationId === uploadKey));
    const sql = await environment.readFailureState({ documentId: source.documentId, deadline });
    assert.equal(sql.scanStatus, 'UNRESOLVED'); assert.equal(sql.cleanRevisionCount, 0);
    assert.equal(sql.extractedTextBytes, 0); assert.equal(sql.uploadOutboxCount, 0);
    const search = await readRawSearch({ documentId: source.documentId, absent: true, deadline });
    assert.equal(search.succeeded, true); assert.equal(search.absent, true);
    let instance;
    for (;;) {
      remaining();
      instance = await environment.readWorkerInstance({ processingId: receipt.processingId, deadline });
      if (instance.runtimeStatus === 'Failed') break;
      assert.ok(['Pending', 'Running', 'ContinuedAsNew'].includes(instance.runtimeStatus));
      await new Promise(done => setTimeout(done, Math.min(1000, remaining())));
    }
    await handle.close(); handle = null; remaining();
    return { succeeded: true, target, azurePaired: false, source, receipt, sql, search, messageReadObservations, runtimeStatus: instance.runtimeStatus,
      worker: observation, message: { messageId: message.message_id, correlationId: message.correlation_id,
        body, applicationProperties: message.application_properties },
      settlement: 'Independent read released its lock; application dead-letter entry retained until teardown',
      scope: 'Unchanged worker retries, managed-identity publication, timer-driven dead-letter and independent queue read. No cross-environment timing or full Service Bus parity claim.' };
  } finally { await handle?.close(); }
}

export const verifyNativeDocumentFailureQueue = verifyDocumentFailureQueue;
