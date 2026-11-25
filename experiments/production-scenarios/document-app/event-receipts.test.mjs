import assert from 'node:assert/strict';
import test from 'node:test';
import { createEventReceipts, eventReceiptHash, eventSourceHash } from './event-receipts.mjs';

const context = { invocationId: '11111111-1111-4111-8111-111111111111', log() {} };
const event = { id: 'actual-event', data: { url: 'https://pilot.blob.core.windows.net/landing/tenant/file', eTag: 'version' } };
const parsed = { blobName: 'tenant/file', etag: 'version' };

test('private receipts conditionally retain the original event and actual duplicate invocation', async () => {
  const writes = [];
  const receipts = createEventReceipts({ blobs: { getContainerClient(name) {
    assert.equal(name, 'event-diagnostics');
    return { getBlockBlobClient(path) { return { async uploadData(bytes, options) {
      writes.push({ path, record: JSON.parse(bytes) });
      assert.equal(options.conditions.ifNoneMatch, '*');
      assert.ok(options.abortSignal instanceof AbortSignal);
    } }; } };
  } } });
  assert.equal(await receipts.received(event, parsed, context), true);
  assert.equal(await receipts.duplicate(event, { correlationId: 'processing' }, { runtimeStatus: 'Completed' }, context), true);
  assert.equal(writes[0].path, `receipts/${eventSourceHash(parsed)}.json`);
  assert.deepEqual(writes[0].record.event, event);
  assert.equal(writes[1].record.eventSha256, eventReceiptHash(event));
  assert.equal(writes[1].record.invocationId, context.invocationId);
  assert.equal(writes[1].record.processingId, 'processing');
  assert.equal(writes[1].record.runtimeStatus, 'Completed');
  assert.equal(eventReceiptHash(event), eventReceiptHash({ data: { eTag: 'version', url: event.data.url }, id: 'actual-event' }));
});

test('receipt failure does not change processing and logs no event or error payload', async () => {
  const logs = [];
  const receipts = createEventReceipts({ blobs: { getContainerClient() { return { getBlockBlobClient() {
    return { async uploadData() { throw new Error('private credential must stay private'); } };
  } }; } } });
  assert.equal(await receipts.received(event, parsed, { ...context, log: value => logs.push(value) }), false);
  assert.deepEqual(logs.map(JSON.parse), [{ stage: 'event_receipt_unavailable' }]);
});

test('oversized receipts do not write data and a conditional duplicate is harmless', async () => {
  let writes = 0;
  const receipts = createEventReceipts({ blobs: { getContainerClient() { return { getBlockBlobClient() {
    return { async uploadData() { writes++; throw Object.assign(new Error('exists'), { statusCode: 412 }); } };
  } }; } } });
  assert.equal(await receipts.received({ ...event, extra: 'x'.repeat(65536) }, parsed, context), false);
  assert.equal(writes, 0);
  assert.equal(await receipts.received(event, parsed, context), true);
  assert.equal(writes, 1);
});

test('unserializable diagnostic input cannot break normal event processing', async () => {
  const event = {}; event.self = event;
  const receipts = createEventReceipts({ blobs: { getContainerClient() { return {}; } } });
  assert.equal(await receipts.received(event, parsed, context), false);
  assert.equal(await receipts.duplicate(event, {}, {}, context), false);
});

test('a stalled diagnostic upload cannot hold the processing handler indefinitely', async () => {
  let signal;
  const receipts = createEventReceipts({ timeoutMs: 10, blobs: { getContainerClient() {
    return { getBlockBlobClient() { return { uploadData(_bytes, options) {
      signal = options.abortSignal; return new Promise(() => {});
    } }; } };
  } } });
  assert.equal(await receipts.received(event, parsed, context), false);
  assert.equal(signal.aborted, true);
});
