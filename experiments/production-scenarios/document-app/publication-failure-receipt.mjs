import { randomUUID } from 'node:crypto';
// Preserve a small record of the actual SDK failure in diagnostic mode. No
// exception message, stack, credential, document bytes or query text is stored.
export async function recordPublicationFailure({ blobs, config, document, error, responseStatus, timeoutMs = 3000 }) {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 3000) return false;
  let timer;
  const controller = new AbortController();
  try {
    const code = typeof error?.code === 'string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(error.code) ? error.code : null;
    const record = { schemaVersion: 1, index: config.searchIndex, documentId: document.document_id,
      revisionId: document.revision_id, httpStatus: Number.isInteger(error?.statusCode) ? error.statusCode : null,
      code, observedAt: new Date().toISOString() };
    const name = `publication-failures/${document.document_id}/${document.revision_id}.json`;
    const attemptId = randomUUID();
    const errorName = typeof error?.name === 'string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(error.name) ? error.name : null;
    const responseObserved = Number.isInteger(responseStatus) && responseStatus >= 100 && responseStatus <= 599;
    const attempt = { ...record, schemaVersion: responseObserved ? 3 : 2, attemptId, errorName,
      ...(responseObserved ? { httpStatus: responseStatus, httpStatusSource: 'sdk-on-response', sdkErrorHttpStatus: record.httpStatus } : {}) };
    const options = { conditions: { ifNoneMatch: '*' }, blobHTTPHeaders: { blobContentType: 'application/json' }, abortSignal: controller.signal };

    await Promise.race([
      Promise.all([
        blobs.getContainerClient('event-diagnostics').getBlockBlobClient(`${name.slice(0, -5)}/attempts/${attemptId}.json`)
          .uploadData(Buffer.from(JSON.stringify(attempt)), options),
        // Retain the original first-failure receipt for existing observers.
        blobs.getContainerClient('event-diagnostics').getBlockBlobClient(name)
          .uploadData(Buffer.from(JSON.stringify(record)), options).catch(error => { if (error?.statusCode !== 412) throw error; }),
      ]),
      new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('Diagnostic deadline')); }, timeoutMs); }),
    ]);
    return true;
  } catch { return false; }
  finally { controller.abort(); clearTimeout(timer); }
}
