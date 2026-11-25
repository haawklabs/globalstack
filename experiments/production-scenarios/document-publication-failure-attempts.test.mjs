import assert from 'node:assert/strict';
import test from 'node:test';
import { readDocumentPublicationFailureAttempts } from './document-publication-failure-attempts.mjs';
const documentId = '00000000-0000-4000-8000-000000000001', revisionId = 'a'.repeat(64);
const prefix = `publication-failures/${documentId}/${revisionId}/attempts/`;
function fixture(statuses) {
  const values = statuses.map((httpStatus,index) => ({ schemaVersion: 2, documentId, revisionId, httpStatus,
    index: 'documents', code: null, errorName: 'RestError', observedAt: '2026-11-17T07:00:00.000Z',
    attemptId: `00000000-0000-4000-8000-${String(index).padStart(12,'0')}` }));
  let reads = 0;
  const xml = () => `<EnumerationResults><Blobs>${values.map(v=>`<Blob><Name>${prefix}${v.attemptId}.json</Name></Blob>`).join('')}</Blobs><NextMarker></NextMarker></EnumerationResults>`;
  const options = { documentId, revisionId, deadline: Date.now()+10000, cache: new Map(), request: async path => {
    if (path.includes('?')) return { status: 200, bodyText: xml() };
    reads++; return { status: 200, body: values.find(v=>path.endsWith(`${v.attemptId}.json`)) };
  } };
  return { values, options, reads:()=>reads };
}
test('later actual denial is selected without losing or rereading the initial inconclusive attempt', async () => {
  const f=fixture([null,403]); const result=await readDocumentPublicationFailureAttempts(f.options);
  assert.equal(result.httpStatus,403); assert.deepEqual(result.receipts.map(v=>v.httpStatus),[null,403]);
  await readDocumentPublicationFailureAttempts(f.options); assert.equal(f.reads(),2);
});
test('an empty complete listing is unavailable, not a manufactured failure receipt', async () => {
  const f=fixture([]),result=await readDocumentPublicationFailureAttempts(f.options);
  assert.equal(result.available,false); assert.deepEqual(result.receipts,[]); assert.equal(result.httpStatus,undefined);
});
test('unexpected actual status cannot be hidden by a later authorization denial', async () => {
  const f=fixture([null,404,403]);assert.equal((await readDocumentPublicationFailureAttempts(f.options)).httpStatus,404);
});
for (const fault of ['wrong-document','wrong-attempt','extra-secret-field','malformed-status','pagination','entity']) {
  test(`failure-attempt reader rejects ${fault}`,async()=>{
    const f=fixture([403]);
    if(fault==='wrong-document') f.values[0].documentId='another';
    if(fault==='wrong-attempt') f.values[0].attemptId='../../outside';
    if(fault==='extra-secret-field') f.values[0].message='must-not-be-retained';
    if(fault==='malformed-status') f.values[0].httpStatus='403';
    const original=f.options.request;
    if(fault==='pagination'||fault==='entity')f.options.request=async path=>{const r=await original(path);if(path.includes('?'))r.bodyText=fault==='entity'?'<!DOCTYPE test>'+r.bodyText:r.bodyText.replace('<NextMarker></NextMarker>','<NextMarker>more</NextMarker>');return r;};
    await assert.rejects(readDocumentPublicationFailureAttempts(f.options));
  });
}

test('an observed wire status survives an SDK deserialization failure without inventing an SDK status', async () => {
  const f = fixture([403]);
  Object.assign(f.values[0], { schemaVersion: 3, errorName: 'TypeError', httpStatusSource: 'sdk-on-response', sdkErrorHttpStatus: null });
  const result = await readDocumentPublicationFailureAttempts(f.options);
  assert.equal(result.httpStatus, 403); assert.equal(result.sdkErrorHttpStatus, null);
  assert.equal(result.httpStatusSource, 'sdk-on-response'); assert.equal(result.errorName, 'TypeError');
});
for (const fault of ['conflicting-status', 'missing-provenance']) test(`wire status receipt rejects ${fault}`, async () => {
  const f = fixture([403]);
  Object.assign(f.values[0], { schemaVersion: 3, httpStatusSource: 'sdk-on-response', sdkErrorHttpStatus: null });
  if (fault === 'conflicting-status') f.values[0].sdkErrorHttpStatus = 404;
  else delete f.values[0].httpStatusSource;
  await assert.rejects(readDocumentPublicationFailureAttempts(f.options));
});
