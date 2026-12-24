import assert from 'node:assert/strict';

export const embeddingDimensions = 768;
export const regionPredicate = "current_setting('app.region', true) = 'all' OR region = current_setting('app.region', true)";
const identifier = value => { assert.match(value, /^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/, 'Role name must be a short identifier'); return `"${value}"`; };

export const schemaStatements = [
  'CREATE EXTENSION IF NOT EXISTS vector',
  `CREATE TABLE IF NOT EXISTS transcripts (
    transcript_id text PRIMARY KEY, blob_name text NOT NULL, content_sha256 char(64) NOT NULL, text_sha256 char(64) NOT NULL,
    region text NOT NULL CHECK (region IN ('north', 'south')), product text NOT NULL, agent text NOT NULL, call_date date NOT NULL,
    sentiment text NOT NULL, topic text NOT NULL, churn_risk text NOT NULL, summary text NOT NULL, redacted_text text NOT NULL,
    duplicate_of text, model text NOT NULL, model_api text NOT NULL, correlation_id text NOT NULL, processed_at timestamptz NOT NULL DEFAULT now())`,
  'CREATE INDEX IF NOT EXISTS transcripts_text ON transcripts (text_sha256)',
  `CREATE TABLE IF NOT EXISTS transcript_embeddings (
    transcript_id text PRIMARY KEY REFERENCES transcripts (transcript_id) ON DELETE CASCADE, region text NOT NULL,
    embedding vector(${embeddingDimensions}) NOT NULL, model text NOT NULL, dimensions int NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS processing_items (
    transcript_id text PRIMARY KEY, blob_name text NOT NULL, etag text, content_sha256 char(64), status text NOT NULL,
    attempts int NOT NULL DEFAULT 0, deliveries int NOT NULL DEFAULT 0, deferrals int NOT NULL DEFAULT 0, dedupe_hits int NOT NULL DEFAULT 0,
    error_code text, error_message text, error_history text[] NOT NULL DEFAULT '{}', next_attempt_at timestamptz, correlation_id text,
    updated_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS payload_manifest (
    id bigserial PRIMARY KEY, transcript_id text NOT NULL, content_sha256 char(64) NOT NULL, purpose text NOT NULL,
    payload_sha256 char(64) NOT NULL, entity_counts jsonb NOT NULL, entity_total int NOT NULL, backstop_hits int NOT NULL,
    correlation_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
  'CREATE INDEX IF NOT EXISTS payload_manifest_transcript ON payload_manifest (transcript_id)',
  `CREATE TABLE IF NOT EXISTS token_ledger (
    window_start timestamptz NOT NULL, window_seconds integer NOT NULL CHECK (window_seconds >= 30), budget int NOT NULL, used int NOT NULL DEFAULT 0, reservations int NOT NULL DEFAULT 0,
    refusals int NOT NULL DEFAULT 0, settled_tokens int NOT NULL DEFAULT 0, PRIMARY KEY (window_start, window_seconds))`,
  'ALTER TABLE token_ledger ADD COLUMN IF NOT EXISTS peak_admitted int NOT NULL DEFAULT 0',
  'ALTER TABLE token_ledger ADD COLUMN IF NOT EXISTS largest_overrun int NOT NULL DEFAULT 0',
];

// Row-level security: the copilot reads only rows of the region set with set_config(..., true) in its
// transaction; with no region set it reads nothing. The processor writes every region.
export function securityStatements({ writer, reader, database }) {
  const w = identifier(writer), r = identifier(reader), db = identifier(database);
  assert.notEqual(w, r, 'Writer and reader must be separate roles');
  const statements = [
    `REVOKE ALL ON DATABASE ${db} FROM PUBLIC`, 'REVOKE ALL ON SCHEMA public FROM PUBLIC',
    `GRANT CONNECT ON DATABASE ${db} TO ${w}, ${r}`, `GRANT USAGE ON SCHEMA public TO ${w}, ${r}`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON transcripts, transcript_embeddings, processing_items, payload_manifest, token_ledger TO ${w}`,
    `GRANT USAGE ON SEQUENCE payload_manifest_id_seq TO ${w}`,
    `REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON transcripts, transcript_embeddings, processing_items, payload_manifest, token_ledger FROM ${r}`,
    `GRANT SELECT ON transcripts, transcript_embeddings, processing_items, payload_manifest, token_ledger TO ${r}`,
    `ALTER ROLE ${r} SET default_transaction_read_only = on`,
  ];
  for (const table of ['transcripts', 'transcript_embeddings']) {
    statements.push(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
      `DROP POLICY IF EXISTS region_read ON ${table}`, `CREATE POLICY region_read ON ${table} FOR SELECT TO ${r} USING (${regionPredicate})`,
      `DROP POLICY IF EXISTS processor_write ON ${table}`, `CREATE POLICY processor_write ON ${table} FOR ALL TO ${w} USING (true) WITH CHECK (true)`);
  }
  return statements;
}

// Fault injection for schema drift and its repair; both are idempotent.
export const driftStatements = {
  drift: [`DO $$ BEGIN IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'transcripts' AND column_name = 'churn_risk')
    THEN ALTER TABLE transcripts RENAME COLUMN churn_risk TO churn_risk_level; END IF; END $$`],
  repair: [`DO $$ BEGIN IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'transcripts' AND column_name = 'churn_risk_level')
    THEN ALTER TABLE transcripts RENAME COLUMN churn_risk_level TO churn_risk; END IF; END $$`],
};

export async function beginItem(db, { transcriptId, blobName, etag, correlationId }) {
  // A new blob version for a dead-lettered or parked item is a replay: its attempts start again.
  const result = await db.query(`INSERT INTO processing_items (transcript_id, blob_name, etag, status, deliveries, correlation_id)
      VALUES ($1, $2, $3, 'processing', 1, $4)
    ON CONFLICT (transcript_id) DO UPDATE SET deliveries = processing_items.deliveries + 1, blob_name = EXCLUDED.blob_name,
      attempts = CASE WHEN processing_items.status IN ('deadlettered', 'parked', 'deleted') AND processing_items.etag IS DISTINCT FROM EXCLUDED.etag THEN 0 ELSE processing_items.attempts END,
      status = CASE WHEN processing_items.status = 'done' AND processing_items.etag = EXCLUDED.etag THEN 'done' ELSE 'processing' END,
      etag = EXCLUDED.etag, correlation_id = EXCLUDED.correlation_id, updated_at = now()
    RETURNING status, attempts, deliveries`, [transcriptId, blobName, etag, correlationId]);
  return result.rows[0];
}

export async function existingTranscript(db, transcriptId) {
  return (await db.query('SELECT transcript_id, content_sha256 FROM transcripts WHERE transcript_id = $1', [transcriptId])).rows[0] ?? null;
}

export async function contentTwin(db, textSha256, transcriptId) {
  const result = await db.query(`SELECT t.transcript_id, t.sentiment, t.topic, t.churn_risk, t.summary, t.redacted_text, t.model, t.model_api,
      e.embedding::text AS embedding, e.model AS embedding_model, e.dimensions
    FROM transcripts t JOIN transcript_embeddings e USING (transcript_id)
    WHERE t.text_sha256 = $1 AND t.transcript_id <> $2 AND t.duplicate_of IS NULL ORDER BY t.transcript_id LIMIT 1`, [textSha256, transcriptId]);
  return result.rows[0] ?? null;
}

export async function markDedupe(db, { transcriptId, contentSha256 }) {
  await db.query(`UPDATE processing_items SET status = 'done', dedupe_hits = dedupe_hits + 1, content_sha256 = COALESCE($2, content_sha256), error_code = NULL, updated_at = now()
    WHERE transcript_id = $1`, [transcriptId, contentSha256]);
}

export async function recordManifest(db, entry) {
  await db.query(`INSERT INTO payload_manifest (transcript_id, content_sha256, purpose, payload_sha256, entity_counts, entity_total, backstop_hits, correlation_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [entry.transcriptId, entry.contentSha256, entry.purpose, entry.payloadSha256,
    JSON.stringify(entry.entityCounts), entry.entityTotal, entry.backstopHits, entry.correlationId]);
}

export const vectorLiteral = vector => {
  assert.ok(Array.isArray(vector) && vector.every(Number.isFinite), 'Embedding must be numeric');
  return `[${vector.join(',')}]`;
};

// One transaction writes the row, its embedding and the item state. Upserts keep reprocessing idempotent.
export async function saveTranscript(pool, row) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO transcripts (transcript_id, blob_name, content_sha256, text_sha256, region, product, agent, call_date, sentiment, topic, churn_risk,
        summary, redacted_text, duplicate_of, model, model_api, correlation_id)
      VALUES ($1, $2, $3, $17, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
      ON CONFLICT (transcript_id) DO UPDATE SET blob_name = EXCLUDED.blob_name, content_sha256 = EXCLUDED.content_sha256, text_sha256 = EXCLUDED.text_sha256, region = EXCLUDED.region,
        product = EXCLUDED.product, agent = EXCLUDED.agent, call_date = EXCLUDED.call_date, sentiment = EXCLUDED.sentiment, topic = EXCLUDED.topic,
        churn_risk = EXCLUDED.churn_risk, summary = EXCLUDED.summary, redacted_text = EXCLUDED.redacted_text, duplicate_of = EXCLUDED.duplicate_of,
        model = EXCLUDED.model, model_api = EXCLUDED.model_api, correlation_id = EXCLUDED.correlation_id, processed_at = now()`,
    [row.transcriptId, row.blobName, row.contentSha256, row.region, row.product, row.agent, row.callDate, row.sentiment, row.topic, row.churnRisk,
      row.summary, row.redactedText, row.duplicateOf ?? null, row.model, row.modelApi, row.correlationId, row.textSha256]);
    await client.query(`INSERT INTO transcript_embeddings (transcript_id, region, embedding, model, dimensions) VALUES ($1, $2, $3::vector, $4, $5)
      ON CONFLICT (transcript_id) DO UPDATE SET region = EXCLUDED.region, embedding = EXCLUDED.embedding, model = EXCLUDED.model, dimensions = EXCLUDED.dimensions`,
    [row.transcriptId, row.region, row.embedding, row.embeddingModel, row.dimensions]);
    await client.query(`UPDATE processing_items SET status = 'done', content_sha256 = $2, error_code = NULL, error_message = NULL, next_attempt_at = NULL, updated_at = now()
      WHERE transcript_id = $1`, [row.transcriptId, row.contentSha256]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

export async function recordFailure(db, { transcriptId, code, message, permanent = false, maxAttempts }) {
  const result = await db.query(`UPDATE processing_items SET attempts = attempts + 1, error_code = $2, error_message = left($3, 300),
      error_history = (error_history || $2::text)[greatest(1, cardinality(error_history) - 18):],
      status = CASE WHEN $4 THEN 'parked' WHEN attempts + 1 >= $5 THEN 'deadlettered' ELSE 'failed' END, updated_at = now()
    WHERE transcript_id = $1 RETURNING status, attempts`, [transcriptId, code, String(message ?? ''), permanent, maxAttempts]);
  return result.rows[0] ?? { status: 'unrecorded', attempts: null };
}

export async function deferItem(db, { transcriptId, code, resumeAt }) {
  await db.query(`UPDATE processing_items SET status = 'deferred', deferrals = deferrals + 1, error_code = $2,
      error_history = (error_history || $2::text)[greatest(1, cardinality(error_history) - 18):], next_attempt_at = $3, updated_at = now()
    WHERE transcript_id = $1`, [transcriptId, code, resumeAt]);
}

export async function dueDeferred(db, limit) {
  return (await db.query(`SELECT transcript_id, blob_name, etag FROM processing_items WHERE status = 'deferred' AND next_attempt_at <= now()
    ORDER BY next_attempt_at, transcript_id LIMIT $1`, [limit])).rows;
}

export async function deleteTranscript(pool, transcriptId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const removed = await client.query('DELETE FROM transcripts WHERE transcript_id = $1', [transcriptId]);
    await client.query('DELETE FROM payload_manifest WHERE transcript_id = $1', [transcriptId]);
    await client.query(`UPDATE processing_items SET status = 'deleted', updated_at = now() WHERE transcript_id = $1`, [transcriptId]);
    await client.query('COMMIT');
    return removed.rowCount;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}
