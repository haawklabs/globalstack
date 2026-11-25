import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readDocumentEventGridDeadLetter } from './document-eventgrid-deadletter.mjs';
const event = { id: '11111111-1111-4111-8111-111111111111', topic: '/test/topic', subject: '/test/blob',
  eventType: 'Microsoft.Storage.BlobCreated', data: { url: 'https://test.blob.core.windows.net/landing/file.txt', eTag: 'etag', contentLength: 12 } };
const listed = name => `<EnumerationResults><Blobs>${name ? `<Blob><Name>${name}</Name></Blob>` : ''}</Blobs><NextMarker></NextMarker></EnumerationResults>`;
const terminal = () => ({ ...structuredClone(event), deadLetterReason: 'MaxDeliveryAttemptsExceeded', deliveryAttempts: 3 });

test('dead-letter observer reads the actual listed blob and verifies exact source fields', async () => {
  const paths = [];
  const result = await readDocumentEventGridDeadLetter({ event, deadline: 100, now: () => 0,
    request: async (path, options) => {
      paths.push(path);assert.equal(options.method, 'GET');assert.ok(options.timeoutMs <= 100);
      return path.includes('?') ? { status: 200, bodyText: listed('delivery/file.json') }
        : { status: 200, body: [terminal()], bodyText: JSON.stringify([terminal()]) };
    } });
  assert.equal(result.found, true);assert.match(result.blobSha256, /^[a-f0-9]{64}$/);
  assert.equal(paths[1], '/event-deadletters/delivery/file.json');
});

test('an empty complete inventory remains an observation, not dead-letter success', async () => {
  const result = await readDocumentEventGridDeadLetter({ event, deadline: 100, now: () => 0,
    request: async () => ({ status: 200, bodyText: listed('') }) });
  assert.equal(result.found, false);
});

for (const mode of ['wrong-etag', 'wrong-url', 'wrong-reason', 'too-few-attempts', 'duplicate-event', 'unsafe-path', 'late', 'malformed-xml']) {
  test(`dead-letter observer refuses ${mode}`, async () => {
    let clock = 0;
    const entry = terminal();
    if (mode === 'wrong-etag') entry.data.eTag = 'different';
    if (mode === 'wrong-url') entry.data.url += '-different';
    if (mode === 'wrong-reason') entry.deadLetterReason = 'OtherReason';
    if (mode === 'too-few-attempts') entry.deliveryAttempts = 1;
    await assert.rejects(readDocumentEventGridDeadLetter({ event, deadline: 100, now: () => clock,
      request: async path => {
        if (mode === 'late') clock = 101;
        if (path.includes('?')) return { status: 200, bodyText: mode === 'malformed-xml' ? '<broken>' : listed(mode === 'unsafe-path' ? '../secret' : 'file.json') };
        const entries = mode === 'duplicate-event' ? [entry, entry] : [entry];
        return { status: 200, body: entries, bodyText: JSON.stringify(entries) };
      } }));
  });
}

test('Azure source correlation verifies broker-assigned identity without requiring a prior event capture', async () => {
  const { id, ...source } = event;
  const entry = { ...terminal(), deliveryAttempts: 1 };
  const result = await readDocumentEventGridDeadLetter({ source, deadline: 100, now: () => 0,
    request: async path => path.includes('?') ? { status: 200, bodyText: listed('file.json') }
      : { status: 200, body: [entry], bodyText: JSON.stringify([entry]) } });
  assert.equal(result.found, true);assert.equal(result.event.id, id);
  await assert.rejects(readDocumentEventGridDeadLetter({ source: { ...source, topic: 'different-topic' }, deadline: 100, now: () => 0,
    request: async path => path.includes('?') ? { status: 200, bodyText: listed('file.json') }
      : { status: 200, body: [entry], bodyText: JSON.stringify([entry]) } }));
});
