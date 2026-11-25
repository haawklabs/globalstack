import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Exercise the public API's registered 10 MiB pilot limit and supported types.
// Rejection alone does not prove unauthorized-upload or backend-absence checks.
export async function verifyDocumentUploadLimits({ request, uploadKey = randomUUID() }) {
  const outcomes = [];
  for (const [name, type, bytes, expectedStatus, expectedError] of [
    ['unsupported-type', 'application/octet-stream', Buffer.from('unsupported pilot document'), 415, 'unsupported_document_type'],
    ['oversized', 'text/plain', Buffer.alloc(10 * 1024 ** 2 + 1, 65), 413, 'file_size_out_of_range'],
  ]) {
    const response = await request('/documents', { method: 'POST', body: bytes, headers: {
      'content-type': type, 'x-document-name': 'limit-probe.txt', 'idempotency-key': uploadKey,
    } });
    assert.equal(response.status, expectedStatus, `${name} upload was not rejected as specified`);
    assert.equal(response.body?.error, expectedError, `${name} rejection did not come from the document application`);
    outcomes.push({ name, bytes: bytes.length, status: response.status, error: response.body.error });
  }
  return { succeeded: true, limitBytes: 10 * 1024 ** 2, outcomes };
}
