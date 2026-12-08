import test from 'node:test';
import assert from 'node:assert/strict';
import { SearchClient } from '@azure/search-documents';
import { createHttpHeaders, RestError } from '@azure/core-rest-pipeline';
import { publishDocument } from './search-publication.mjs';

for (const operation of ['upload', 'delete']) test(`pinned Search SDK reports an empty 403 response as a RestError with the wire status (${operation})`, async () => {
  const records = [], requests = [];
  const client = new SearchClient('https://synthetic.search.windows.net', 'documents',
    { getToken: async () => ({ token: 'synthetic-transport-only', expiresOnTimestamp: Date.now() + 3600000 }) },
    { retryOptions: { maxRetries: 0 }, httpClient: { sendRequest: async request => {
      requests.push(request); return { request, status: 403, headers: createHttpHeaders(), bodyAsText: '' };
    } } });
  const blobs = { getContainerClient() { return { getBlockBlobClient() { return {
    uploadData: async bytes => records.push(JSON.parse(bytes)),
  }; } }; } };
  await assert.rejects(publishDocument({ search: client, blobs, config: { searchIndex: 'documents' }, operation,
    document: { document_id: 'owned', revision_id: 'revision' }, diagnostics: true }),
    error => error instanceof RestError && error.statusCode === 403);
  assert.equal(requests.length, 1);
  const receipt = records.find(value => value.schemaVersion === 3);
  assert.equal(receipt.httpStatus, 403); assert.equal(receipt.httpStatusSource, 'sdk-on-response');
  assert.equal(receipt.sdkErrorHttpStatus, 403); assert.equal(receipt.errorName, 'RestError');
  assert.ok(!JSON.stringify(records).includes('synthetic-transport-only'));
});
