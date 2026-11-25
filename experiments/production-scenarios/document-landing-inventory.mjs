import assert from 'node:assert/strict';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

// Enumerate the whole container. A tenant prefix could hide a misplaced write.
export async function readLandingInventory({ request, deadline, now = Date.now, maxPages = 100 }) {
  const parser = new XMLParser({ ignoreAttributes: true, parseTagValue: false,
    isArray: name => name === 'Blob' });
  const seen = new Set();
  let marker = '', blobCount = 0;
  for (let page = 1; page <= maxPages; page++) {
    const remaining = deadline - now();
    assert.ok(remaining > 0, 'Landing inventory deadline exhausted');
    const query = new URLSearchParams({ restype: 'container', comp: 'list', maxresults: '1000' });
    if (marker) query.set('marker', marker);
    const response = await request(`/landing?${query}`, { method: 'GET', captureBodyText: true,
      timeoutMs: Math.min(30000, remaining), maxResponseBytes: 1024 * 1024 });
    assert.ok(now() < deadline, 'Landing inventory deadline exhausted');
    assert.equal(response.status, 200, 'Landing inventory request failed');
    const xml = response.bodyText;
    assert.ok(typeof xml === 'string' && Buffer.byteLength(xml) <= 1024 * 1024, 'Landing inventory XML unavailable or oversized');
    assert.ok(!/<!DOCTYPE|<!ENTITY/i.test(xml), 'Landing inventory must not contain declarations');
    assert.equal(XMLValidator.validate(xml), true, 'Landing inventory XML malformed');
    const parsed = parser.parse(xml);
    const root = parsed.EnumerationResults;
    assert.ok(root && typeof root === 'object', 'Landing inventory root missing');
    assert.ok(Object.hasOwn(root, 'Blobs') && Object.hasOwn(root, 'NextMarker'), 'Landing inventory incomplete');
    const blobs = root.Blobs;
    assert.ok(blobs === '' || (blobs && typeof blobs === 'object'
      && Object.keys(blobs).every(key => key === 'Blob')), 'Landing inventory blob collection malformed');
    const items = blobs === '' ? [] : (blobs.Blob ?? []);
    assert.ok(Array.isArray(items) && items.every(item => typeof item.Name === 'string' && item.Name.length > 0),
      'Landing inventory contains malformed blobs');
    blobCount += items.length;
    assert.equal(typeof root.NextMarker, 'string', 'Landing inventory marker malformed');
    marker = root.NextMarker;
    if (!marker) return { complete: true, blobCount, pages: page };
    assert.ok(!seen.has(marker), 'Landing inventory marker repeated');
    seen.add(marker);
  }
  throw new Error('Landing inventory pagination incomplete');
}
