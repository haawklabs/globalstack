import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

// Read broker-produced blobs. This observer never writes or replays events.
export async function readDocumentEventGridDeadLetter({ event, source, request, deadline, now = Date.now }) {
  const expected = event ?? source;
  if (event) assert.match(event.id ?? '', /^[a-f0-9-]{36}$/i);
  assert.equal(expected?.eventType, 'Microsoft.Storage.BlobCreated');
  assert.ok(typeof expected.topic === 'string' && expected.topic.length > 0);
  assert.ok(typeof expected.subject === 'string' && expected.subject.length > 0);
  assert.ok(typeof expected.data?.url === 'string' && typeof expected.data.eTag === 'string');
  assert.ok(Number.isSafeInteger(expected.data.contentLength) && expected.data.contentLength >= 0);
  const parser = new XMLParser({ parseTagValue: false, isArray: name => name === 'Blob' });
  const seen = new Set();
  let marker = '';
  for (let page = 0; page < 20; page++) {
    const send = async path => {
      assert.ok(now() < deadline, 'Event Grid dead-letter observation deadline exhausted');
      const result = await request(path, { method: 'GET', captureBodyText: true,
        maxResponseBytes: 4 * 1024 ** 2, timeoutMs: Math.min(15000, deadline - now()) });
      assert.ok(now() < deadline, 'Event Grid dead-letter response exceeded deadline');
      assert.equal(result.status, 200);
      return result;
    };
    const query = new URLSearchParams({ restype: 'container', comp: 'list', maxresults: '100' });
    if (marker) query.set('marker', marker);
    const listed = await send(`/event-deadletters?${query}`);
    assert.equal(typeof listed.bodyText, 'string');
    assert.ok(!/<!DOCTYPE|<!ENTITY/i.test(listed.bodyText));
    assert.equal(XMLValidator.validate(listed.bodyText), true);
    const root = parser.parse(listed.bodyText).EnumerationResults;
    assert.ok(root && Object.hasOwn(root, 'Blobs') && typeof root.NextMarker === 'string');
    assert.ok(root.Blobs === '' || root.Blobs && typeof root.Blobs === 'object'
      && Object.keys(root.Blobs).every(key => key === 'Blob'));
    const blobs = root.Blobs === '' ? [] : root.Blobs.Blob ?? [];
    assert.ok(Array.isArray(blobs) && blobs.length <= 100);
    for (const blob of blobs) {
      assert.equal(typeof blob.Name, 'string');
      assert.ok(blob.Name.length > 0 && blob.Name.length < 2048
        && blob.Name.split('/').every(part => part && part !== '.' && part !== '..'));
      const path = `/event-deadletters/${blob.Name.split('/').map(encodeURIComponent).join('/')}`;
      const downloaded = await send(path);
      const entries = downloaded.body ?? JSON.parse(downloaded.bodyText);
      assert.ok(Array.isArray(entries) && entries.length <= 1000);
      const matches = entries.filter(item => event ? item.id === event.id
        : item.data?.url === expected.data.url && item.data?.eTag === expected.data.eTag);
      if (!matches.length) continue;
      assert.equal(matches.length, 1, 'A dead-letter blob duplicates the source event');
      const matched = matches[0];
      assert.match(matched.id ?? '', /^[a-f0-9-]{36}$/i);
      for (const key of ['topic', 'subject', 'eventType']) assert.equal(matched[key], expected[key]);
      for (const key of ['url', 'eTag', 'contentLength']) assert.equal(matched.data?.[key], expected.data?.[key]);
      assert.ok((event ? ['MaxDeliveryAttemptsExceeded'] : ['MaxDeliveryAttemptsExceeded', 'TimeToLiveExceeded']).includes(matched.deadLetterReason));
      assert.ok(Number.isInteger(matched.deliveryAttempts) && matched.deliveryAttempts >= (event ? 3 : 1));
      const raw = downloaded.bodyText;
      assert.equal(typeof raw, 'string');
      return { found: true, directlyObserved: true, path, event: matched,
        blobSha256: createHash('sha256').update(raw).digest('hex'), blobBytes: Buffer.byteLength(raw),
        observedAt: new Date(now()).toISOString() };
    }
    marker = root.NextMarker;
    if (!marker) return { found: false, directlyObserved: true };
    assert.ok(!seen.has(marker), 'Dead-letter pagination repeated a marker');
    seen.add(marker);
  }
  throw new Error('Dead-letter inventory exceeded its page bound');
}
