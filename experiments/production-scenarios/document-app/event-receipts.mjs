import { DefaultAzureCredential } from '@azure/identity';
import { BlobServiceClient } from '@azure/storage-blob';

import { eventReceiptHash, eventSourceHash } from './event-receipt-identity.mjs';
export { eventReceiptHash, eventSourceHash } from './event-receipt-identity.mjs';

// Explicit diagnostic mode retains private event envelopes for operator replay.
// Receipt availability never controls the normal document-processing outcome.
export function createEventReceipts({ env = process.env, blobs, timeoutMs = 3000, now = () => new Date().toISOString() } = {}) {
  const client = blobs ?? new BlobServiceClient(env.STORAGE_ENDPOINT,
    new DefaultAzureCredential({ managedIdentityClientId: env.AZURE_CLIENT_ID }));
  const container = client.getContainerClient('event-diagnostics');
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 3000) throw new Error('Invalid receipt timeout');
  const write = async (name, record, context) => {
    let timer;
    const controller = new AbortController();
    try {
      const bytes = Buffer.from(JSON.stringify(record));
      if (bytes.length > 65536) throw new Error('Receipt exceeds diagnostic limit');
      await Promise.race([
        container.getBlockBlobClient(name).uploadData(bytes, {
          conditions: { ifNoneMatch: '*' }, blobHTTPHeaders: { blobContentType: 'application/json' },
          abortSignal: controller.signal,
        }),
        new Promise((_, reject) => { timer = setTimeout(() => {
          controller.abort(); reject(new Error('Receipt deadline exceeded'));
        }, timeoutMs); }),
      ]);
      return true;
    } catch (error) {
      if (error.statusCode === 412) return true;
      context.log(JSON.stringify({ stage: 'event_receipt_unavailable' }));
      return false;
    } finally { clearTimeout(timer); }
  };
  const attempt = async (context, operation) => {
    try { return await operation(); }
    catch { context.log(JSON.stringify({ stage: 'event_receipt_unavailable' })); return false; }
  };
  return {
    async received(event, parsed, context) {
      return attempt(context, () => {
        if (Buffer.byteLength(JSON.stringify(event)) > 64000) throw new Error('Event exceeds diagnostic limit');
        return write(`receipts/${eventSourceHash(parsed)}.json`, { schemaVersion: 1,
          eventSha256: eventReceiptHash(event), event, receivedAt: now(), invocationId: context.invocationId }, context);
      });
    },
    async duplicate(event, input, existing, context) {
      return attempt(context, () => {
        const eventSha256 = eventReceiptHash(event);
        if (!/^[a-f0-9-]{36}$/i.test(context.invocationId ?? '')) {
          context.log(JSON.stringify({ stage: 'event_receipt_unavailable' })); return false;
        }
        return write(`duplicates/${eventSha256}/${context.invocationId}.json`, { schemaVersion: 1,
          eventSha256, processingId: input.correlationId, runtimeStatus: existing.runtimeStatus,
          invocationId: context.invocationId, observedAt: now() }, context);
      });
    },
  };
}
