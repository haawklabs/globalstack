// In-memory stand-in for the statements the processor issues, enough to test its state machine.
export function createFakeDb({ failOn } = {}) {
  const state = { items: new Map(), transcripts: new Map(), embeddings: new Map(), manifest: [], ledger: new Map(), statements: [] };
  const rows = (list = []) => ({ rows: list, rowCount: list.length });
  async function query(text, params = []) {
    const sql = typeof text === 'string' ? text : text.text;
    state.statements.push(sql);
    if (failOn) { const error = failOn(sql, params); if (error) throw error; }
    if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return rows();
    if (sql.includes('INSERT INTO processing_items')) {
      const [id, blobName, etag, correlationId] = params;
      const item = state.items.get(id);
      if (!item) { state.items.set(id, { transcript_id: id, blob_name: blobName, etag, status: 'processing', attempts: 0, deliveries: 1, deferrals: 0, dedupe_hits: 0, correlation_id: correlationId, history: [] }); }
      else {
        item.deliveries++;
        if (['deadlettered', 'parked', 'deleted'].includes(item.status) && item.etag !== etag) item.attempts = 0;
        item.status = item.status === 'done' && item.etag === etag ? 'done' : 'processing';
        Object.assign(item, { etag, blob_name: blobName, correlation_id: correlationId });
      }
      const current = state.items.get(id);
      return rows([{ status: current.status, attempts: current.attempts, deliveries: current.deliveries }]);
    }
    if (sql.startsWith('SELECT transcript_id, content_sha256 FROM transcripts')) {
      const row = state.transcripts.get(params[0]);
      return rows(row ? [{ transcript_id: row.transcript_id, content_sha256: row.content_sha256 }] : []);
    }
    if (sql.includes("SET status = 'done', dedupe_hits")) {
      const item = state.items.get(params[0]); item.status = 'done'; item.dedupe_hits++; if (params[1]) item.content_sha256 = params[1];
      return rows();
    }
    if (sql.includes('FROM transcripts t JOIN transcript_embeddings')) {
      const twin = [...state.transcripts.values()].filter(row => row.text_sha256 === params[0] && row.transcript_id !== params[1] && !row.duplicate_of)
        .sort((a, b) => a.transcript_id.localeCompare(b.transcript_id))[0];
      if (!twin) return rows();
      const embedding = state.embeddings.get(twin.transcript_id);
      return rows([{ ...twin, embedding: embedding.embedding, embedding_model: embedding.model, dimensions: embedding.dimensions }]);
    }
    if (sql.includes('INSERT INTO payload_manifest')) {
      const [transcriptId, contentSha256, purpose, payloadSha256, entityCounts, entityTotal, backstopHits, correlationId] = params;
      state.manifest.push({ transcriptId, contentSha256, purpose, payloadSha256, entityCounts: JSON.parse(entityCounts), entityTotal, backstopHits, correlationId });
      return rows();
    }
    if (sql.includes('INSERT INTO transcripts')) {
      const [transcript_id, blob_name, content_sha256, region, product, agent, call_date, sentiment, topic, churn_risk, summary, redacted_text, duplicate_of, model, model_api, correlation_id, text_sha256] = params;
      state.transcripts.set(transcript_id, { transcript_id, blob_name, content_sha256, text_sha256, region, product, agent, call_date, sentiment, topic, churn_risk, summary, redacted_text, duplicate_of, model, model_api, correlation_id });
      return rows();
    }
    if (sql.includes('INSERT INTO transcript_embeddings')) {
      const [id, region, embedding, model, dimensions] = params;
      state.embeddings.set(id, { region, embedding, model, dimensions });
      return rows();
    }
    if (sql.includes("UPDATE processing_items SET status = 'done', content_sha256")) {
      Object.assign(state.items.get(params[0]), { status: 'done', content_sha256: params[1], error_code: null });
      return rows();
    }
    if (sql.includes('SET attempts = attempts + 1')) {
      const [id, code, , permanent, max] = params; const item = state.items.get(id);
      item.attempts++; item.error_code = code; item.history.push(code);
      item.status = permanent ? 'parked' : item.attempts >= max ? 'deadlettered' : 'failed';
      return rows([{ status: item.status, attempts: item.attempts }]);
    }
    if (sql.includes("SET status = 'deferred'")) {
      const item = state.items.get(params[0]); Object.assign(item, { status: 'deferred', error_code: params[1], next_attempt_at: params[2] }); item.deferrals++; item.history.push(params[1]);
      return rows();
    }
    if (sql.includes("WHERE status = 'deferred' AND next_attempt_at <= now()")) {
      return rows([...state.items.values()].filter(item => item.status === 'deferred' && item.next_attempt_at <= (state.now ?? new Date())).slice(0, params[0])
        .map(item => ({ transcript_id: item.transcript_id, blob_name: item.blob_name, etag: item.etag })));
    }
    if (sql.startsWith('DELETE FROM transcripts')) {
      const existed = state.transcripts.delete(params[0]); state.embeddings.delete(params[0]);
      return { rows: [], rowCount: existed ? 1 : 0 };
    }
    if (sql.startsWith('DELETE FROM payload_manifest')) { state.manifest = state.manifest.filter(entry => entry.transcriptId !== params[0]); return rows(); }
    if (sql.includes("SET status = 'deleted'")) { const item = state.items.get(params[0]); if (item) item.status = 'deleted'; return rows(); }
    if (sql.startsWith('INSERT INTO token_ledger')) {
      const key = params[0].toISOString() + '/' + params.at(-1); const row = state.ledger.get(key);
      if (row) row.budget = params[1]; else state.ledger.set(key, { budget: params[1], used: 0, reservations: 0, refusals: 0, settled: 0, peak_admitted: 0, largest_overrun: 0 });
      return rows();
    }
    if (sql.includes('SET used = used + $2')) {
      const row = state.ledger.get(params[0].toISOString() + '/' + params.at(-1));
      if (row.used + params[1] > row.budget) return rows();
      row.used += params[1]; row.reservations++;
      row.peak_admitted = Math.max(row.peak_admitted, row.used);
      return rows([{ used: row.used, budget: row.budget }]);
    }
    if (sql.includes('SET refusals = refusals + 1')) { state.ledger.get(params[0].toISOString() + '/' + params.at(-1)).refusals++; return rows(); }
    if (sql.includes('SET used = GREATEST')) {
      const row = state.ledger.get(params[0].toISOString() + '/' + params.at(-1)); row.used = Math.max(0, row.used - params[1] + params[2]); row.settled += params[2];
      row.largest_overrun = Math.max(row.largest_overrun, params[2] - params[1]);
      return rows();
    }
    throw new Error(`fake db does not handle: ${sql.slice(0, 80)}`);
  }
  const client = { query, release() {} };
  return { state, query, connect: async () => client };
}
