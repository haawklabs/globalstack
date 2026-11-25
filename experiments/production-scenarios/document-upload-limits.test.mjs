import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDocumentUploadLimits } from './document-upload-limits.mjs';

test('upload limits require the application-specific rejection, not an authentication or proxy failure', async () => {
  for (const response of [
    { status: 202, body: {} },
    { status: 401, body: { error: 'unauthorized' } },
    { status: 415, body: { error: 'proxy-error' } },
  ]) await assert.rejects(verifyDocumentUploadLimits({ request: async () => response }));
});
test('accepting an oversized body cannot pass after a correct type rejection', async () => {
  let calls = 0;
  await assert.rejects(verifyDocumentUploadLimits({ request: async () => ++calls === 1
    ? { status: 415, body: { error: 'unsupported_document_type' } } : { status: 202, body: {} } }), /oversized/);
  assert.equal(calls, 2);
});
