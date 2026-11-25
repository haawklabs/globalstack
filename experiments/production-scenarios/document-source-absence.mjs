import assert from 'node:assert/strict';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export async function readDurableSourceAbsence({ request, blobUrl, deadline, now = Date.now, maxPages = 20 }) {
  const seen = new Set();
  let marker = '', matchingInstances = 0, observedInstances = 0;
  for (let page = 1; page <= maxPages; page++) {
    assert.ok(now() < deadline, 'Durable absence deadline exhausted');
    const response = await request('/runtime/webhooks/durabletask/instances?showInput=true&top=100', {
      method: 'GET', timeoutMs: Math.min(15000, deadline - now()), maxResponseBytes: 1024 * 1024,
      headers: marker ? { 'x-ms-continuation-token': marker } : {},
    });
    assert.ok(now() < deadline, 'Durable absence deadline exhausted');
    assert.equal(response.status, 200, 'Durable absence read failed');
    assert.ok(Array.isArray(response.body), 'Durable listing malformed');
    for (const item of response.body) {
      assert.ok(item?.input && typeof item.input === 'object', 'Durable input unavailable during absence check');
      if (item.input.blobUrl === blobUrl) matchingInstances++;
      observedInstances++;
    }
    marker = response.headers?.['x-ms-continuation-token'] ?? '';
    assert.equal(typeof marker, 'string');
    if (!marker) return { complete: true, matchingInstances, observedInstances, pages: page };
    assert.ok(!seen.has(marker), 'Durable absence pagination repeated');
    seen.add(marker);
  }
  throw new Error('Durable absence pagination incomplete');
}

export async function readSqlSourceAbsence({ pool, documentId }) {
  assert.match(documentId, uuid);
  const result = await pool.query(`SELECT
    (SELECT count(*)::int FROM scanned_documents WHERE document_id=$1) AS documents,
    (SELECT count(*)::int FROM document_revisions WHERE document_id=$1) AS revisions,
    (SELECT count(*)::int FROM document_outbox WHERE document_id=$1) AS outbox`, [documentId]);
  assert.equal(result.rows.length, 1, 'SQL absence observation unavailable');
  const row = result.rows[0];
  for (const field of ['documents', 'revisions', 'outbox']) {
    assert.ok(Number.isSafeInteger(row[field]) && row[field] >= 0, 'SQL absence count malformed');
  }
  return { complete: true, documents: row.documents, revisions: row.revisions, outbox: row.outbox };
}

export async function readSearchSourceAbsence({ request, documentId, deadline, now = Date.now }) {
  assert.match(documentId, uuid);
  assert.ok(now() < deadline, 'Search absence deadline exhausted');
  const response = await request('/indexes/documents/docs/search?api-version=2025-09-01', {
    method: 'POST', timeoutMs: Math.min(15000, deadline - now()), maxResponseBytes: 1024 * 1024,
    body: { search: '*', filter: `document_id eq '${documentId}'`, select: 'document_id', count: true, top: 2 },
  });
  assert.ok(now() < deadline, 'Search absence deadline exhausted');
  assert.equal(response.status, 200, 'Raw Search absence read failed');
  const count = response.body?.['@odata.count'], rows = response.body?.value;
  assert.ok(Number.isSafeInteger(count) && count >= 0 && Array.isArray(rows) && count >= rows.length
    && !response.body?.['@odata.nextLink'] && !response.body?.['@search.nextPageParameters'], 'Raw Search absence response malformed');
  assert.ok(rows.every(row => row.document_id === documentId), 'Raw Search returned an unrelated source');
  assert.ok(count !== 0 || rows.length === 0);
  return { complete: true, count };
}
