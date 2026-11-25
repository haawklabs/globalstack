import assert from 'node:assert/strict';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

// Read immutable SDK-attempt receipts. A missing status never establishes denial.
export async function readDocumentPublicationFailureAttempts({ documentId, revisionId, request, deadline, cache = new Map(), now = Date.now }) {
  assert.match(documentId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  assert.match(revisionId, /^[a-f0-9]{64}$/);
  const remaining = () => { const left = deadline - now(); assert.ok(left > 0, 'Failure receipt deadline exhausted'); return left; };
  const prefix = `publication-failures/${documentId}/${revisionId}/attempts/`;
  const query = new URLSearchParams({ restype: 'container', comp: 'list', prefix, maxresults: '256' });
  const response = await request(`/event-diagnostics?${query}`, { method: 'GET', captureBodyText: true,
    maxResponseBytes: 512 * 1024, timeoutMs: Math.min(15000, remaining()) }); remaining();
  assert.equal(response.status, 200);
  const xml = response.bodyText;
  assert.ok(typeof xml === 'string' && Buffer.byteLength(xml) <= 512 * 1024 && !/<!DOCTYPE|<!ENTITY/i.test(xml));
  assert.equal(XMLValidator.validate(xml), true);
  const root = new XMLParser({ ignoreAttributes: true, parseTagValue: false, isArray: name => name === 'Blob' }).parse(xml).EnumerationResults;
  assert.ok(root && Object.hasOwn(root, 'Blobs')); assert.equal(root.NextMarker, '', 'Failure receipt inventory exceeds its bound');
  assert.ok(root.Blobs === '' || root.Blobs && Object.keys(root.Blobs).every(key => key === 'Blob'));
  const blobs = root.Blobs === '' ? [] : root.Blobs.Blob ?? [];
  assert.ok(Array.isArray(blobs) && blobs.length <= 256);
  const receipts = [], names = new Set();
  for (const blob of blobs) {
    assert.ok(typeof blob.Name === 'string' && blob.Name.startsWith(prefix));
    const id = blob.Name.slice(prefix.length); assert.match(id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/i);
    assert.ok(!names.has(blob.Name)); names.add(blob.Name);
    const path = `/event-diagnostics/${blob.Name}`;
    if (!cache.has(path)) {
      const result = await request(path, { method: 'GET', maxResponseBytes: 8192, timeoutMs: Math.min(15000, remaining()) }); remaining();
      assert.equal(result.status, 200);
      const value = result.body;
      const fields = ['attemptId','code','documentId','errorName','httpStatus','index','observedAt','revisionId','schemaVersion'];
      assert.ok([2, 3].includes(value.schemaVersion));
      if (value.schemaVersion === 3) {
        fields.push('httpStatusSource', 'sdkErrorHttpStatus');
        assert.equal(value.httpStatusSource, 'sdk-on-response');
        assert.ok(Number.isInteger(value.httpStatus));
        assert.ok(value.sdkErrorHttpStatus === null || value.sdkErrorHttpStatus === value.httpStatus,
          'SDK exception and observed response statuses conflict');
      }
      assert.deepEqual(Object.keys(value).sort(), fields.sort());
      for (const field of ['code','errorName']) assert.ok(value[field] === null || typeof value[field] === 'string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(value[field]));
      assert.ok(typeof value.index === 'string' && value.index.length <= 128);
      assert.equal(typeof value.observedAt, 'string');
      assert.equal(value.attemptId, id.slice(0, -5));
      assert.equal(value.documentId, documentId); assert.equal(value.revisionId, revisionId);
      assert.ok(value.httpStatus === null || Number.isInteger(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599);
      assert.ok(Number.isFinite(Date.parse(value.observedAt)));
      cache.set(path, value);
    }
    receipts.push(cache.get(path));
  }
  if (!receipts.length) return { directlyObserved: true, available: false, receipts };
  const selected = receipts.find(value => value.httpStatus !== null && value.httpStatus !== 403)
    ?? receipts.find(value => value.httpStatus === 403) ?? receipts[0];
  return { directlyObserved: true, available: true, ...selected, receipts };
}
