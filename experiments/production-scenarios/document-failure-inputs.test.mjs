import assert from 'node:assert/strict';
import test from 'node:test';
import { loadDocumentFailureFixtures, verifyDocumentFailureInputs } from './document-failure-inputs.mjs';

async function fixture() {
  let time = 0, current;
  const { fixtures } = await loadDocumentFailureFixtures();
  const uploadKeys = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
  return { fixtures, uploadKeys, deadline: 90000, now: () => time, sleep: async ms => { time += ms; },
    request: async (_path, options) => {
      if (options.method === 'POST') {
        const i = uploadKeys.indexOf(options.headers['idempotency-key']);
        if (i === 0) return { status: 413, body: { error: 'file_size_out_of_range' } };
        current = { documentId: uploadKeys[i], sha256: fixtures[i].sha256, etag: '"version"' };
        return { status: 202, body: current };
      }
      return { status: 200, body: { ...current, scan_status: 'UNRESOLVED', blob_version: 'version' } };
    },
    readFailureState: async probe => ({ complete: true, documentId: probe.documentId, blobVersion: probe.blobVersion,
      scanStatus: 'UNRESOLVED', extractedTextBytes: 0, cleanRevisionCount: 0, uploadOutboxCount: 0 }),
    readRawSearch: async probe => ({ succeeded: true, directlyObserved: true, documentId: probe.documentId, absent: true }),
  };
}

test('empty rejection and unresolved malformed and encrypted inputs retain the observation window and backend absence', async () => {
  const result = await verifyDocumentFailureInputs(await fixture());
  assert.equal(result.succeeded, true); assert.equal(result.outcomes.length, 3);
  assert.ok(result.outcomes.slice(1).every(row => row.observedWindowMs >= 30000));
  assert.equal(result.workflowTerminalStateClaimed, false); assert.equal(result.scannerFailureReasonClaimed, false);
});

test('a clean revision cannot be hidden by an unresolved public status', async () => {
  const options = await fixture(), original = options.readFailureState;
  options.readFailureState = async probe => ({ ...await original(probe), cleanRevisionCount: 1 });
  await assert.rejects(verifyDocumentFailureInputs(options));
});

test('Search publication of a failed input cannot pass', async () => {
  const options = await fixture();
  options.readRawSearch = async probe => ({ succeeded: true, directlyObserved: true, documentId: probe.documentId, absent: false });
  await assert.rejects(verifyDocumentFailureInputs(options));
});

test('a later clean status fails instead of ending the observation early', async () => {
  const options = await fixture(), original = options.request;
  let polls = 0;
  options.request = async (path, supplied) => {
    const response = await original(path, supplied);
    if (supplied.method === 'GET' && ++polls > 2) response.body.scan_status = 'CLEAN';
    return response;
  };
  await assert.rejects(verifyDocumentFailureInputs(options), /became a resolved/);
});

