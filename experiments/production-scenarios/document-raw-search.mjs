import assert from 'node:assert/strict';

const path = '/indexes/documents/docs/search?api-version=2025-09-01';
const select = 'document_id,tenant_id,revision_id,scan_status,extracted_text';

// Observe the Search HTTP surface directly. Public API filtering must not hide
// stale revisions or documents that remain indexed after deletion.
export async function verifyDocumentRawSearch({ request, documentId, tenantId, revisionId,
  expectedText, absent = false, obsoleteText, deadline, now = Date.now,
  sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  assert.ok(typeof documentId === 'string' && documentId.length > 0);
  assert.ok(typeof tenantId === 'string' && tenantId.length > 0);
  assert.ok(Number.isFinite(deadline));
  if (!absent) {
    assert.ok(typeof revisionId === 'string' && revisionId.length > 0);
    assert.ok(typeof expectedText === 'string' && expectedText.length > 0);
  }
  const filter = `document_id eq '${documentId.replaceAll("'", "''")}'`;
  const observations = [];
  async function query(search, extra = {}) {
    assert.ok(now() < deadline, 'Raw Search evidence deadline exhausted');
    const body = { search, filter, select, count: true, top: 2, ...extra };
    const response = await request(path, { method: 'POST', body, timeoutMs: Math.min(30000, deadline - now()) });
    assert.ok(now() < deadline, 'Raw Search response exceeded evidence deadline');
    assert.equal(response.status, 200, 'Raw Search request failed');
    const count = response.body?.['@odata.count'], rows = response.body?.value;
    assert.ok(Number.isSafeInteger(count) && count >= 0 && Array.isArray(rows)
      && count >= rows.length && !response.body?.['@odata.nextLink'] && !response.body?.['@search.nextPageParameters'], 'Malformed raw Search response');
    for (const row of rows) {
      assert.equal(row.document_id, documentId, 'Raw Search returned a different document');
      assert.equal(row.tenant_id, tenantId, 'Raw Search returned a different tenant');
    }
    observations.push({ query: body, status: response.status, count,
      rows: rows.map(row => ({ documentId: row.document_id, tenantId: row.tenant_id,
        revisionId: row.revision_id, scanStatus: row.scan_status })) });
    return { count, rows };
  }
  for (;;) {
    const current = await query('*');
    const row = current.rows[0];
    let matched = absent ? current.count === 0 && current.rows.length === 0
      : current.count === 1 && current.rows.length === 1 && row.revision_id === revisionId
        && row.scan_status === 'CLEAN' && typeof row.extracted_text === 'string'
        && row.extracted_text.includes(expectedText)
        && (!obsoleteText || !row.extracted_text.includes(obsoleteText));
    if (matched && obsoleteText) {
      const previous = await query(obsoleteText, { searchFields: 'extracted_text' });
      matched = previous.count === 0 && previous.rows.length === 0;
    }
    if (matched) return { succeeded: true, directlyObserved: true, absent, documentId,
      ...(!absent ? { revisionId } : {}), observations };
    assert.ok(now() < deadline, 'Raw Search did not reach the expected lifecycle state');
    await sleep(Math.min(500, Math.max(0, deadline - now())));
  }
}
