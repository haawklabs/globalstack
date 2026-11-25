import assert from 'node:assert/strict';

const searchPath = '/indexes/documents/docs/search?api-version=2025-09-01';
const fields = ['document_id', 'revision_id', 'scan_status', 'tenant_id', 'owner_id', 'read_groups'];

// Privileged fixture changes remain in the operator harness. Application code
// uses the same authenticated public routes in both deployment environments.
export function createDocumentAuthorizationObserver({ documentId, revisionId, withDatabase, requestSearch,
  retainPrivate = async () => {} }) {
  assert.match(documentId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  assert.match(revisionId, /^[a-f0-9]{64}$/);
  const remaining = deadline => { const value = deadline - Date.now(); assert.ok(value > 0, 'Authorization fixture deadline exhausted'); return value; };
  const submittedSearch = new Map();
  const readSql = async pool => {
    const result = await pool.query(`SELECT d.document_id,d.tenant_id AS document_tenant,a.tenant_id AS access_tenant,
      a.owner_id,a.read_groups,d.revision_id,d.scan_status,
      (SELECT count(*) FROM document_outbox o WHERE o.document_id=d.document_id AND o.delivery_state='pending') AS pending
      FROM scanned_documents d JOIN document_access a ON a.document_id=d.document_id WHERE d.document_id=$1`, [documentId]);
    assert.equal(result.rows.length, 1, 'The controlled document must still exist in both SQL tables');
    const row = result.rows[0];
    assert.equal(row.document_id, documentId); assert.equal(row.revision_id?.trim(), revisionId);
    assert.equal(row.scan_status, 'CLEAN'); assert.equal(row.document_tenant, row.access_tenant);
    assert.equal(Number(row.pending), 0, 'Pending publication could overwrite the fixture');
    return { tenantId: row.document_tenant, ownerId: row.owner_id, readGroups: row.read_groups };
  };
  const readSearch = async deadline => {
    const response = await requestSearch(searchPath, { method: 'POST', deadline, timeoutMs: Math.min(10000, remaining(deadline)),
      body: { search: '*', filter: `document_id eq '${documentId}'`, select: fields.join(','), top: 2, count: true } });
    remaining(deadline);
    await retainPrivate({ kind: 'authorization-raw-search', observedAt: new Date().toISOString(), response });
    assert.equal(response.status, 200); assert.equal(response.body?.['@odata.count'], 1);
    assert.equal(response.body?.value?.length, 1);
    const row = response.body.value[0];
    assert.equal(row.document_id, documentId); assert.equal(row.revision_id, revisionId); assert.equal(row.scan_status, 'CLEAN');
    return Object.fromEntries(fields.map(field => [field, row[field]]));
  };
  const readState = async ({ deadline }) => {
    const sql = await withDatabase({ deadline, readOnly: true }, readSql); remaining(deadline);
    return { directlyObserved: true, documentId, revisionId, scanStatus: 'CLEAN', undeliveredOutbox: 0,
      sql, search: await readSearch(deadline) };
  };
  function expected(mutation) {
    assert.equal(mutation.documentId, documentId); assert.equal(mutation.revisionId, revisionId);
    assert.ok(['sql', 'search'].includes(mutation.layer) && ['owner', 'tenant'].includes(mutation.kind));
    const value = structuredClone(mutation.baseline[mutation.layer]);
    value[mutation.layer === 'sql' ? (mutation.kind === 'owner' ? 'ownerId' : 'tenantId')
      : (mutation.kind === 'owner' ? 'owner_id' : 'tenant_id')] = mutation.value;
    return value;
  }
  const changeSql = async (mutation, restoring) => {
    const changed = expected(mutation), baseline = mutation.baseline.sql;
    await withDatabase({ deadline: mutation.deadline, readOnly: false }, async pool => {
      const client = await pool.connect();
      const bounded = { query: async (text, values = []) => {
        const left = remaining(mutation.deadline);
        await client.query({ text: "SELECT set_config('statement_timeout',$1,false)",
          values: [String(Math.min(10000, left))], query_timeout: Math.min(10000, left) });
        const result = await client.query({ text, values, query_timeout: Math.min(10000, remaining(mutation.deadline)) });
        remaining(mutation.deadline); return result;
      } };
      try {
        await bounded.query('BEGIN');
        // Lock both records before checking the fixture's identity and values.
        await bounded.query(`SELECT d.document_id FROM scanned_documents d JOIN document_access a
          ON a.document_id=d.document_id WHERE d.document_id=$1 FOR UPDATE OF d,a`, [documentId]);
        const current = await readSql(bounded);
        if (restoring && JSON.stringify(current) === JSON.stringify(baseline)) { await bounded.query('COMMIT'); return; }
        assert.deepEqual(current, restoring ? changed : baseline, 'Conditional SQL fixture guard failed');
        const target = restoring ? baseline : changed;
        const access = await bounded.query('UPDATE document_access SET tenant_id=$2,owner_id=$3 WHERE document_id=$1 RETURNING document_id',
          [documentId, target.tenantId, target.ownerId]);
        const document = await bounded.query('UPDATE scanned_documents SET tenant_id=$2 WHERE document_id=$1 AND revision_id=$3 RETURNING document_id',
          [documentId, target.tenantId, revisionId]);
        assert.equal(access.rowCount, 1); assert.equal(document.rowCount, 1);
        assert.deepEqual(await readSql(bounded), target);
        await bounded.query('COMMIT');
      } catch (error) { await client.query({ text: 'ROLLBACK', query_timeout: 10000 }).catch(() => {}); throw error; }
      finally { client.release(); }
    });
  };
  const changeSearch = async (mutation, restoring) => {
    const changed = expected(mutation), baseline = mutation.baseline.search;
    const currentSql = await withDatabase({ deadline: mutation.deadline, readOnly: true }, readSql);
    assert.deepEqual(currentSql, mutation.baseline.sql, 'Search fixture requires unchanged SQL authorization');
    const current = await readSearch(mutation.deadline);
    const fixtureKey = `${mutation.layer}:${mutation.kind}`;
    const submitted = submittedSearch.get(fixtureKey);
    const atBaseline = JSON.stringify(current) === JSON.stringify(baseline);
    if (restoring && atBaseline && !submitted) return;
    if (!restoring || !atBaseline) assert.deepEqual(current, restoring ? changed : baseline, 'Conditional Search fixture guard failed');
    const target = restoring ? baseline : changed;
    if (!restoring) submittedSearch.set(fixtureKey, { submitted: true, acknowledged: false });
    const response = await requestSearch('/indexes/documents/docs/search.index?api-version=2025-09-01', {
      method: 'POST', deadline: mutation.deadline, timeoutMs: Math.min(10000, remaining(mutation.deadline)),
      body: { value: [{ '@search.action': 'merge', document_id: documentId,
        tenant_id: target.tenant_id, owner_id: target.owner_id, read_groups: target.read_groups }] } });
    await retainPrivate({ kind: 'authorization-search-fixture-write', restoring, response });
    assert.equal(response.status, 200); assert.equal(response.body?.value?.length, 1);
    assert.equal(response.body.value[0].key, documentId); assert.equal(response.body.value[0].status, true);
    if (!restoring) submittedSearch.get(fixtureKey).acknowledged = true;
    const limit = mutation.deadline;
    for (;;) {
      const observed = await readSearch(limit);
      if (JSON.stringify(observed) === JSON.stringify(target)) {
        if (restoring && submitted && !submitted.acknowledged) {
          throw new Error('The original Search fixture write was unconfirmed; restoration ordering remains unsafe');
        }
        return;
      }
      await new Promise(done => setTimeout(done, Math.min(250, remaining(limit))));
    }
  };
  return { readState,
    applyMutation: mutation => mutation.layer === 'sql' ? changeSql(mutation, false) : changeSearch(mutation, false),
    restoreMutation: mutation => mutation.layer === 'sql' ? changeSql(mutation, true) : changeSearch(mutation, true) };
}
