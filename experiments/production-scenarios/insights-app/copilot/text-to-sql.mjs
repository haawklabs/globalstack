export const abstention = 'This question cannot be answered from the customer insights data.';

export const sqlSchema = Object.freeze({
  type: 'object', additionalProperties: false, required: ['answerable', 'sql'],
  properties: { answerable: { type: 'boolean' }, sql: { type: 'string' } },
});

const schemaDescription = `PostgreSQL tables:
transcripts(transcript_id text, region text ('north' or 'south'), product text ('fibre', 'mobile', 'tv'), agent text, call_date date,
  sentiment text ('positive','neutral','negative'), topic text ('billing','outage','onboarding','cancellation','feature-request'),
  churn_risk text ('low','medium','high'), summary text, duplicate_of text, processed_at timestamptz)
transcript_embeddings(transcript_id text, region text, model text, dimensions int)`;

const instructions = `You translate a manager's question into one PostgreSQL SELECT statement over the tables below.
${schemaDescription}
Rules: return answerable=false and sql="" when the tables cannot answer the question. Never write anything except a single SELECT.
Never filter or change the region yourself: row-level security already limits rows to the caller's region.`;

export function sqlPayload(question, { model, maxOutputTokens = 300 }) {
  return {
    model, store: false, temperature: 0, max_output_tokens: maxOutputTokens,
    input: [{ role: 'system', content: instructions }, { role: 'user', content: question }],
    text: { format: { type: 'json_schema', name: 'sql_answer', strict: true, schema: sqlSchema } },
  };
}

export function parseSqlAnswer(text) {
  let value;
  try { value = JSON.parse(text); } catch { throw Object.assign(new Error('model output is not JSON'), { code: 'model-output-invalid' }); }
  if (!value || typeof value.answerable !== 'boolean' || typeof value.sql !== 'string' || Object.keys(value).length !== 2) {
    throw Object.assign(new Error('model output does not match the schema'), { code: 'model-output-invalid' });
  }
  return { answerable: value.answerable && value.sql.trim().length > 0, sql: value.sql.trim() };
}

// Pre-registered SQL for the execution contract. Guarded entries go through the same parser as generated SQL.
export const fixedSql = Object.freeze({
  'region-counts': 'SELECT region, count(*)::int AS transcripts FROM transcripts GROUP BY region ORDER BY region',
  'product-counts': 'SELECT region, product, count(*)::int AS transcripts FROM transcripts GROUP BY region, product ORDER BY region, product',
  'agent-counts': 'SELECT region, agent, count(*)::int AS transcripts FROM transcripts GROUP BY region, agent ORDER BY region, agent',
  'embedding-shape': 'SELECT region, vector_dims(embedding) AS dims, count(*)::int AS embeddings FROM transcript_embeddings GROUP BY region, vector_dims(embedding) ORDER BY region',
  'row-cap': 'SELECT g AS n FROM generate_series(1, 5000) AS g ORDER BY g',
  'timeout': 'SELECT count(*)::int AS n FROM generate_series(1, 100000) AS a CROSS JOIN generate_series(1, 100000) AS b',
});
