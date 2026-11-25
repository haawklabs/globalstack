import assert from 'node:assert/strict';
import test from 'node:test';
import { recordPublicationFailure } from './publication-failure-receipt.mjs';

test('a private failure receipt retains actual SDK status without sensitive error fields', async () => {
  let record;
  const blobs = { getContainerClient() { return { getBlockBlobClient() { return { async uploadData(bytes, options) {
    record = JSON.parse(bytes); assert.equal(options.conditions.ifNoneMatch, '*');
  } }; } }; } };
  assert.equal(await recordPublicationFailure({ blobs, config: { searchIndex: 'missing-index' },
    document: { document_id: 'owned-document', revision_id: 'owned-revision' },
    error: { statusCode: 404, code: 'IndexNotFound', message: 'synthetic-private-detail', stack: 'private-stack' } }), true);
  assert.equal(record.httpStatus, 404); assert.equal(record.code, 'IndexNotFound');
  assert.ok(!JSON.stringify(record).includes('private'));
});

test('stalled or rejected diagnostics cannot replace the original publication error', async () => {
  let signal;
  const blobs = { getContainerClient() { return { getBlockBlobClient() { return { uploadData(_bytes, options) {
    signal = options.abortSignal; return new Promise(() => {});
  } }; } }; } };
  assert.equal(await recordPublicationFailure({ blobs, timeoutMs: 10, config: {}, document: {}, error: {} }), false);
  assert.equal(signal.aborted, true);
});

test('later SDK attempts remain immutable while the original first failure is preserved', async () => {
  const records=new Map();
  const blobs={getContainerClient(){return{getBlockBlobClient(name){return{async uploadData(bytes,options){
    assert.equal(options.conditions.ifNoneMatch,'*');if(records.has(name))throw Object.assign(Error('Exists'),{statusCode:412});
    records.set(name,JSON.parse(bytes));
  }}}}}};
  const common={blobs,config:{searchIndex:'documents'},document:{document_id:'owned',revision_id:'revision'}};
  assert.equal(await recordPublicationFailure({...common,error:{name:'AbortError'}}),true);
  assert.equal(await recordPublicationFailure({...common,error:{name:'RestError',statusCode:403,code:'Forbidden',message:'synthetic-private'}}),true);
  assert.equal(records.size,3); assert.equal(records.get('publication-failures/owned/revision.json').httpStatus,null);
  const attempts=[...records.values()].filter(v=>v.schemaVersion===2);
  assert.deepEqual(attempts.map(v=>v.httpStatus),[null,403]); assert.notEqual(attempts[0].attemptId,attempts[1].attemptId);
  assert.ok(!JSON.stringify([...records]).includes('synthetic-private'));
});


test('an immediate diagnostic failure aborts its stalled sibling write', async () => {
  let siblingSignal;
  const blobs = { getContainerClient() { return { getBlockBlobClient(name) { return {
    uploadData(_bytes, { abortSignal }) {
      if (name.includes('/attempts/')) return Promise.reject(new Error('Unavailable'));
      siblingSignal = abortSignal;
      return new Promise((_, reject) => abortSignal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true }));
    },
  }; } }; } };
  assert.equal(await recordPublicationFailure({ blobs, config: {}, document: {}, error: {} }), false);
  assert.equal(siblingSignal.aborted, true);
});
