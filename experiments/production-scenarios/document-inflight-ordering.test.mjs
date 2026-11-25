import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { verifyDocumentInflightOrdering } from './document-inflight-ordering.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
function fixture() {
  const fixtures = ['older', 'newer'].map(text => ({ base64: Buffer.from(text).toString('base64'),
    sha256: hash(text), mediaType: 'application/pdf', expectedText: text }));
  let newerRequested = false;
  const processingId = hash('older-instance'), revisionId = hash('newer-revision');
  const options = { fixtures, deadline: Date.now() + 10000,
    request: async (_path, request) => {
      if (request.method === 'PUT') newerRequested = true;
      return { status: 202, body: { documentId: 'document', sha256: request.method === 'POST' ? fixtures[0].sha256 : fixtures[1].sha256,
        etag: request.method === 'POST' ? '"older"' : '"newer"' } };
    },
    readOlderStarted: async () => ({ directlyObserved: true, sourceReadCompleted: true,
      referencedBlobSha256: fixtures[0].sha256, documentId: 'document', blobVersion: 'older', processingId,
      eventReceiptVerified: true, runtimeLogSha256: hash('source log'), runtimeStatus: 'Running' }),
    readNewerCommitted: async () => ({ directlyObserved: true, sqlSha256: fixtures[1].sha256,
      blobVersion: 'newer', documentId: 'document', revisionId, rawSearchRevisionId: revisionId,
      rawSearchDirectlyObserved: true, olderInstanceId: processingId, olderRuntimeStatus: 'Running' }),
    readOlderFinished: async () => ({ directlyObserved: true, processingId, runtimeStatus: 'Completed',
      outputState: 'stale', scannerContentSha256: fixtures[0].sha256, scannerLogSha256: hash('scanner log') }),
    verifyRetainedNewer: async () => ({ directlyObserved: true, sqlSha256: fixtures[1].sha256,
      revisionId, rawSearchRevisionId: revisionId, rawSearchDirectlyObserved: true }),
  };
  return { options, newerRequested: () => newerRequested };
}

test('ordering verifier accepts the required observation sequence without writing runtime state', async () => {
  const { options } = fixture(); const observed = [];
  const report = await verifyDocumentInflightOrdering({ ...options, observe: event => observed.push(event.phase) });
  assert.equal(report.succeeded, true);
  assert.deepEqual(observed, ['older-upload', 'older-read-before-update', 'newer-update',
    'newer-visible-older-unfinished', 'older-stale-write-guard', 'newer-retained']);
});

test('late duplicate completion cannot qualify as in-flight stale processing', async () => {
  const { options, newerRequested } = fixture();
  const original = options.readOlderStarted;
  options.readOlderStarted = async source => ({ ...await original(source), runtimeStatus: 'Completed' });
  await assert.rejects(() => verifyDocumentInflightOrdering(options), /unfinished/);
  assert.equal(newerRequested(), false);
});

test('missing actual source read, missed overlap, duplicate output and overwritten data each fail qualification', async () => {
  for (const [callback, changes] of [
    ['readOlderStarted', { sourceReadCompleted: false }],
    ['readOlderStarted', { referencedBlobSha256: hash('wrong bytes') }],
    ['readNewerCommitted', { olderRuntimeStatus: 'Completed' }],
    ['readNewerCommitted', { rawSearchDirectlyObserved: false }],
    ['readOlderFinished', { outputState: 'duplicate' }],
    ['readOlderFinished', { scannerContentSha256: hash('wrong scan') }],
    ['verifyRetainedNewer', { revisionId: hash('old revision') }],
  ]) {
    const { options } = fixture(); const original = options[callback];
    options[callback] = async input => ({ ...await original(input), ...changes });
    await assert.rejects(() => verifyDocumentInflightOrdering(options));
  }
});

test('an observation that exceeds the shared deadline cannot qualify', async () => {
  const { options } = fixture(); let current = 0;
  options.now = () => current; options.deadline = 100;
  options.observe = async () => { current = 101; };
  await assert.rejects(() => verifyDocumentInflightOrdering(options), /deadline/);
});
