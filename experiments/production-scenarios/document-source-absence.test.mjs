import assert from 'node:assert/strict';
import test from 'node:test';
import { readDurableSourceAbsence, readSqlSourceAbsence, readSearchSourceAbsence } from './document-source-absence.mjs';

const documentId = '11111111-1111-4111-8111-111111111111';

test('Durable absence inspects later pages and cannot hide an excluded source', async () => {
  let calls = 0;
  const result = await readDurableSourceAbsence({ blobUrl: 'https://source.invalid/excluded', deadline: Date.now() + 1000,
    request: async (_path, options) => ++calls === 1
      ? { status: 200, body: [], headers: { 'x-ms-continuation-token': 'later' } }
      : (assert.equal(options.headers['x-ms-continuation-token'], 'later'),
        { status: 200, body: [{ input: { blobUrl: 'https://source.invalid/excluded' } }] }) });
  assert.equal(result.complete, true);
  assert.equal(result.matchingInstances, 1);
  assert.equal(result.pages, 2);
});

test('forbidden, missing-input and incomplete Durable observations fail closed', async () => {
  for (const response of [
    { status: 403, body: [] }, { status: 200, body: [{ input: null }] },
    { status: 200, body: [], headers: { 'x-ms-continuation-token': 'unfinished' } },
  ]) await assert.rejects(readDurableSourceAbsence({ blobUrl: 'excluded', deadline: Date.now() + 1000,
    maxPages: 1, request: async () => response }));
});

test('SQL absence reads metadata, revisions and outbox with one bound document identity', async () => {
  const result = await readSqlSourceAbsence({ documentId, pool: { query: async (sql, values) => {
    assert.deepEqual(values, [documentId]);
    assert.ok(sql.includes('scanned_documents') && sql.includes('document_revisions') && sql.includes('document_outbox'));
    return { rows: [{ documents: 0, revisions: 1, outbox: 0 }] };
  } } });
  assert.equal(result.revisions, 1);
  await assert.rejects(readSqlSourceAbsence({ documentId, pool: { query: async () => ({ rows: [] }) } }));
});

test('raw Search absence preserves a nonzero hit and rejects filtered or malformed observations', async () => {
  const result = await readSearchSourceAbsence({ documentId, deadline: Date.now() + 1000,
    request: async () => ({ status: 200, body: { '@odata.count': 1, value: [{ document_id: documentId }] } }) });
  assert.equal(result.count, 1);
  for (const response of [
    { status: 401, body: {} }, { status: 200, body: { value: [] } },
    { status: 200, body: { '@odata.count': 0, value: [], '@odata.nextLink': 'unread' } },
  ]) await assert.rejects(readSearchSourceAbsence({ documentId, deadline: Date.now() + 1000, request: async () => response }));
});
