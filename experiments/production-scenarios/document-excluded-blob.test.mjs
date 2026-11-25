import assert from 'node:assert/strict';
import test from 'node:test';
import { createExcludedBlobOperations } from './document-excluded-blob.mjs';

const source = { container: 'quarantine', blobName: 'tenant/excluded-11111111-1111-4111-8111-111111111111.txt',
  bytes: Buffer.from('synthetic'), payloadSha256: 'a'.repeat(64) };

test('excluded Blob PUT is conditional and ambiguous responses permit ownership-checked cleanup', async () => {
  const methods = [];
  const operations = createExcludedBlobOperations({ request: async (_path, options) => {
    methods.push(options.method);
    if (options.method === 'PUT') { assert.equal(options.headers['if-none-match'], '*'); throw new Error('synthetic lost upload response'); }
    if (options.method === 'GET') return { status: 200, bodySha256: source.payloadSha256, headers: { etag: 'current' } };
    assert.equal(options.headers['if-match'], 'current');
    return { status: 202 };
  } });
  await assert.rejects(operations.writeSource(source), /lost upload response/);
  assert.equal((await operations.removeSource(source)).status, 202);
  assert.deepEqual(methods, ['PUT', 'GET', 'DELETE']);
});

test('changed source bytes cannot be deleted by the exclusion probe', async () => {
  let calls = 0;
  const operations = createExcludedBlobOperations({ request: async () => {
    calls++; return { status: 200, bodySha256: 'b'.repeat(64), headers: { etag: 'other' } };
  } });
  await assert.rejects(operations.removeSource(source), /bytes changed/);
  assert.equal(calls, 1);
});

test('identical replacement bytes cannot authorize deletion of a later version', async () => {
  let calls = 0;
  const operations = createExcludedBlobOperations({ request: async () => {
    calls++; return { status: 200, bodySha256: source.payloadSha256, headers: { etag: 'replacement' } };
  } });
  await assert.rejects(operations.removeSource({ ...source, etag: 'created-version' }), /version changed/);
  assert.equal(calls, 1);
});
