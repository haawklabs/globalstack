import assert from 'node:assert/strict';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function boundedFaultQuery(client, deadline) {
  assert.ok(Number.isFinite(deadline));
  return async (text, values) => {
    let remaining = deadline - Date.now();
    assert.ok(remaining > 0, 'Fault SQL deadline exhausted');
    if (!['BEGIN', 'ROLLBACK'].includes(text)) {
      await client.query("SELECT pg_catalog.set_config('statement_timeout',$1,true), pg_catalog.set_config('lock_timeout',$2,true)",
        [String(Math.min(10000, remaining)), String(Math.min(5000, remaining))]);
      remaining = deadline - Date.now();
      assert.ok(remaining > 0, 'Fault SQL configuration exceeded deadline');
    }
    const result = await client.query(text, values);
    assert.ok(Date.now() < deadline, 'Fault SQL operation exceeded deadline');
    return result;
  };
}

export async function readDocumentAtomicityState({ pool, tenantId, documentId }) {
  assert.match(tenantId, uuid); assert.match(documentId, uuid);
  const rows = (await pool.query(`SELECT d.scan_status, d.blob_version,
    coalesce(octet_length(d.extracted_text),0)::integer AS extracted_text_bytes,
    (SELECT count(*)::integer FROM document_revisions r WHERE r.document_id=d.document_id
      AND r.outcome->>'status'='clean') AS clean_revision_count,
    (SELECT count(*)::integer FROM document_outbox o WHERE o.document_id=d.document_id
      AND o.operation='upload') AS upload_outbox_count
    FROM scanned_documents d WHERE d.document_id=$1 AND d.tenant_id=$2`, [documentId, tenantId])).rows;
  assert.ok(rows.length <= 1);
  if (!rows.length) return { complete: true, documentId, scanStatus: 'ABSENT', extractedTextBytes: 0,
    cleanRevisionCount: 0, uploadOutboxCount: 0 };
  const row = rows[0];
  return { complete: true, documentId, scanStatus: row.scan_status, blobVersion: row.blob_version,
    extractedTextBytes: row.extracted_text_bytes, cleanRevisionCount: row.clean_revision_count,
    uploadOutboxCount: row.upload_outbox_count };
}

// The operator injects one failure after the application's metadata/revision
// writes and before its outbox insertion. Sequence advances survive rollback.
export function documentAtomicityFault({ runId, tenantId, documentId, uploadKey, workerRole }) {
  assert.match(runId, /^[a-f0-9]{12}$/);
  for (const value of [tenantId, documentId, uploadKey]) assert.match(value, uuid);
  assert.match(workerRole, /^[a-z][a-z0-9_]{0,62}$/);
  const name = `gs_atomicity_${runId}`, sequence = `${name}_attempts`;
  let installationAttempted = false;
  return {
    name, tenantId, documentId, uploadKey, workerRole,
    async install(pool, { deadline = Date.now() + 30000 } = {}) {
      assert.ok(Number.isFinite(deadline) && Date.now() < deadline);
      const client = await pool.connect();
      const query = boundedFaultQuery(client, deadline);
      try {
        await query('BEGIN');
        const existing = await query(`SELECT pg_catalog.to_regclass($1) AS sequence,
          pg_catalog.to_regprocedure($2) AS function,
          EXISTS(SELECT 1 FROM pg_catalog.pg_trigger WHERE tgname=$3 AND tgrelid='public.document_outbox'::regclass) AS trigger`,
        [`public.${sequence}`, `public.${name}()`, name]);
        assert.deepEqual(existing.rows, [{ sequence: null, function: null, trigger: false }], 'Fault names already exist');
        installationAttempted = true;
        await query(`CREATE SEQUENCE public.${sequence}`);
        await query(`GRANT USAGE ON SEQUENCE public.${sequence} TO "${workerRole}"`);
        await query(`CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql
          SET search_path=pg_catalog AS $$ BEGIN
          IF NEW.operation='upload' AND NEW.document_id='${documentId}'::uuid
            AND NEW.payload->>'tenant_id'='${tenantId}'
            AND NEW.payload->>'root_correlation_id'='${uploadKey}'
            AND current_user='${workerRole}' THEN
            PERFORM pg_catalog.nextval('public.${sequence}'::pg_catalog.regclass);
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='controlled_outbox_failure';
          END IF;
          RETURN NEW; END $$`);
        await query(`CREATE TRIGGER ${name} BEFORE INSERT ON public.document_outbox
          FOR EACH ROW EXECUTE FUNCTION public.${name}()`);
        await query('COMMIT');

      } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
      finally { client.release(); }
      return this.read(pool);
    },
    async read(pool) {
      const result = await pool.query(`SELECT last_value::text, is_called FROM public.${sequence}`);
      assert.equal(result.rowCount, 1);
      const row = result.rows[0], attempts = row.is_called ? Number(row.last_value) : 0;
      assert.ok(Number.isSafeInteger(attempts) && attempts >= 0);
      return { directlyObserved: true, attempts, requiredWorkerRole: workerRole, workerRoleMatched: attempts > 0,
        configuredSqlState: 'P0001', scope: 'Outbox insertion for the exact tenant, document and upload identity' };
    },
    async remove(pool, { deadline = Date.now() + 30000 } = {}) {
      // A fresh operator pool may perform cleanup after a failed connection.
      // Exact validated names are retained, with no wildcard or CASCADE removal.
      assert.ok(installationAttempted, 'No owned fault installation was attempted');
      assert.ok(Number.isFinite(deadline) && Date.now() < deadline);
      const client = await pool.connect();
      const query = boundedFaultQuery(client, deadline);
      try {
        await query('BEGIN');
        await query(`DROP TRIGGER IF EXISTS ${name} ON public.document_outbox`);
        await query(`DROP FUNCTION IF EXISTS public.${name}()`);
        await query(`DROP SEQUENCE IF EXISTS public.${sequence}`);
        await query('COMMIT');

      } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
      finally { client.release(); }
      assert.ok(Date.now() < deadline, 'Fault cleanup verification deadline exhausted');
      const found = await pool.query(`SELECT
        EXISTS(SELECT 1 FROM pg_catalog.pg_trigger WHERE tgname=$1 AND tgrelid='public.document_outbox'::regclass) AS trigger_present,
        pg_catalog.to_regprocedure($2) IS NOT NULL AS function_present,
        pg_catalog.to_regclass($3) IS NOT NULL AS sequence_present`,
      [name, `public.${name}()`, `public.${sequence}`]);
      assert.ok(Date.now() < deadline, 'Fault cleanup verification exceeded deadline');
      assert.deepEqual(found.rows, [{ trigger_present: false, function_present: false, sequence_present: false }]);
      return { triggerAbsent: true, functionAbsent: true, sequenceAbsent: true };
    },
  };
}
