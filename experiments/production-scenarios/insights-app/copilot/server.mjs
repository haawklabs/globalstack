import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { AccessError } from './auth.mjs';
import { abstention, fixedSql, parseSqlAnswer, sqlPayload } from './text-to-sql.mjs';
import { GuardRejection } from '../lib/sql-guard.mjs';
import { executeGuarded, mapDatabaseError, QueryError, withRegion } from '../lib/region-sql.mjs';
import { ServiceError } from '../lib/http.mjs';
import { embeddingDimensions } from '../lib/repository.mjs';
import { genAiAttributes, inSpan } from '../lib/telemetry.mjs';

const json = (res, status, body, headers = {}) => {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': payload.length, 'cache-control': 'no-store', ...headers });
  res.end(payload);
};
const readJson = async (req, limit = 32 * 1024) => {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > limit) throw new AccessError(413, 'payload_too_large'); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new AccessError(400, 'invalid_json'); }
};
const errorBody = error => error instanceof AccessError ? [error.status, { error: error.code }]
  : error instanceof GuardRejection ? [422, { outcome: 'rejected', error: 'sql-rejected', reason: error.reason, rowCount: 0, rows: [] }]
    : error instanceof QueryError ? [error.status, { outcome: 'error', error: error.code, sqlState: error.sqlState ?? null }]
      : error instanceof ServiceError ? [503, { outcome: 'error', error: 'model-unavailable', service: error.service, status: error.status }]
        : error.code === 'model-output-invalid' ? [502, { outcome: 'error', error: 'model-output-invalid' }]
          : [500, { error: 'internal_error' }];

// Analytics copilot. Every route except health needs a mapped Entra caller; ops routes need an ops caller.
export function createApp({ verify, pool, model, tracer, config, log = entry => console.log(JSON.stringify(entry)) }) {
  const run = (sql, principal) => executeGuarded(pool, { sql, region: principal.region, rowCap: config.rowCap, statementTimeoutMs: config.statementTimeoutMs });
  const asOps = principal => { if (!principal.ops) throw new AccessError(403, 'ops_required'); };
  const all = (work, options) => withRegion(pool, 'all', work, options).catch(error => { throw mapDatabaseError(error); });

  const routes = {
    'POST /api/ask': async (principal, req, correlationId) => {
      const { question } = await readJson(req);
      if (typeof question !== 'string' || !question.trim() || question.length > 1000) throw new AccessError(400, 'invalid_question');
      const generated = await inSpan(tracer, `chat ${config.chatDeployment}`, genAiAttributes({ operation: 'chat', model: config.chatDeployment, correlationId }), async span => {
        const result = await model.structured(sqlPayload(question, { model: config.chatDeployment }));
        span.setAttributes(genAiAttributes({ operation: 'chat', model: config.chatDeployment, correlationId, usage: result.usage }));
        return { ...parseSqlAnswer(result.text), api: result.api };
      });
      if (!generated.answerable) return { outcome: 'abstain', answer: abstention, sql: null, rowCount: 0, rows: [], modelApi: generated.api };
      try {
        return { outcome: 'answered', guard: { accepted: true }, modelApi: generated.api, generatedSql: generated.sql, ...await run(generated.sql, principal) };
      } catch (error) {
        if (error instanceof GuardRejection) throw Object.assign(error, { generatedSql: generated.sql });
        throw error;
      }
    },
    'POST /api/sql/run': async (principal, req) => {
      const { sql } = await readJson(req);
      return { outcome: 'answered', guard: { accepted: true }, ...await run(String(sql ?? ''), principal) };
    },
    'GET /api/ops/status': async principal => { asOps(principal); return all(async client => {
      const items = (await client.query(`SELECT transcript_id, status, attempts, deliveries, deferrals, dedupe_hits, error_code, error_history, correlation_id, etag
        FROM processing_items ORDER BY transcript_id`)).rows;
      // Read churn_risk through to_jsonb so the status endpoint keeps working while the column is renamed (schema drift).
      const transcripts = (await client.query(`SELECT transcript_id, region, product, sentiment, topic, to_jsonb(transcripts)->>'churn_risk' AS churn_risk, model, model_api, duplicate_of, content_sha256 FROM transcripts ORDER BY transcript_id`)).rows;
      const embeddings = (await client.query('SELECT model, dimensions, vector_dims(embedding) AS dims, count(*)::int AS n FROM transcript_embeddings GROUP BY 1, 2, 3')).rows;
      const ledger = (await client.query('SELECT window_start, window_seconds, budget, used, reservations, refusals, settled_tokens, peak_admitted, largest_overrun FROM token_ledger ORDER BY window_start, window_seconds')).rows;
      const manifest = (await client.query('SELECT transcript_id, count(*)::int AS payloads, sum(entity_total)::int AS entities FROM payload_manifest GROUP BY transcript_id')).rows;
      return { items, transcripts, embeddings, ledger, manifest };
    }); },
    'POST /api/ops/transcripts': async (principal, req) => {
      asOps(principal);
      const { ids } = await readJson(req);
      if (!Array.isArray(ids) || ids.length > 50 || !ids.every(id => typeof id === 'string')) throw new AccessError(400, 'invalid_ids');
      return all(async client => ({
        transcripts: (await client.query(`SELECT t.transcript_id, t.region, t.sentiment, t.topic, t.churn_risk, t.summary, t.redacted_text, t.model, t.model_api, t.duplicate_of,
            t.correlation_id, e.model AS embedding_model, e.dimensions, vector_dims(e.embedding) AS dims
          FROM transcripts t LEFT JOIN transcript_embeddings e USING (transcript_id) WHERE t.transcript_id = ANY($1) ORDER BY t.transcript_id`, [ids])).rows,
        manifest: (await client.query(`SELECT transcript_id, purpose, payload_sha256, entity_counts, entity_total, backstop_hits, correlation_id
          FROM payload_manifest WHERE transcript_id = ANY($1) ORDER BY id`, [ids])).rows,
        embeddings: (await client.query('SELECT transcript_id FROM transcript_embeddings WHERE transcript_id = ANY($1)', [ids])).rows.map(row => row.transcript_id),
      }));
    },
    'POST /api/ops/write-probe': async principal => {
      asOps(principal);
      const probe = async readOnly => {
        const client = await pool.connect();
        try {
          await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN READ WRITE');
          await client.query("INSERT INTO token_ledger (window_start, window_seconds, budget) VALUES ('2000-01-01T00:00:00Z', 300, 1)");
          await client.query('ROLLBACK');
          return { rejected: false };
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          return { rejected: true, sqlState: /^[0-9A-Z]{5}$/.test(error.code ?? '') ? error.code : null };
        } finally { client.release(); }
      };
      return { readWrite: await probe(false), readOnly: await probe(true) };
    },
    'GET /api/ops/pool-check': async principal => {
      asOps(principal);
      await Promise.all(Array.from({ length: config.poolMax * 2 }, (_, i) =>
        withRegion(pool, i % 2 ? 'south' : 'north', client => client.query('SELECT count(*)::int AS n FROM transcripts'))));
      const clients = await Promise.all(Array.from({ length: config.poolMax }, () => pool.connect()));
      try {
        const connections = [];
        for (const client of clients) {
          const row = (await client.query("SELECT pg_backend_pid() AS pid, current_setting('app.region', true) AS region, (SELECT count(*)::int FROM transcripts) AS visible")).rows[0];
          connections.push({ region: row.region ?? null, visible: row.visible, pid: row.pid });
        }
        return { connections: connections.map(({ region, visible }) => ({ region, visible })), distinct: new Set(connections.map(item => item.pid)).size,
          clean: connections.every(item => !item.region && item.visible === 0) };
      } finally { for (const client of clients) client.release(); }
    },
  };

  return createServer(async (req, res) => {
    const correlationId = /^[A-Za-z0-9-]{8,64}$/.test(req.headers['x-correlation-id'] ?? '') ? req.headers['x-correlation-id'] : randomUUID();
    const url = new URL(req.url, 'http://app');
    const started = Date.now();
    let principal;
    try {
      if (req.method === 'GET' && url.pathname === '/healthz') return json(res, 200, { status: 'ok', revision: config.revision, rowCap: config.rowCap });
      principal = await verify(req.headers.authorization);
      const body = await inSpan(tracer, 'insights.copilot', { 'insights.correlation_id': correlationId, 'http.route': url.pathname, 'insights.region': principal.region }, async () => {
        const fixed = /^\/api\/sql\/fixed\/([a-z-]{1,40})$/.exec(url.pathname);
        if (fixed && req.method === 'POST') {
          if (!Object.hasOwn(fixedSql, fixed[1])) throw new AccessError(404, 'unknown_sql_id');
          return { outcome: 'answered', id: fixed[1], ...await run(fixedSql[fixed[1]], principal) };
        }
        const similar = /^\/api\/vector\/similar\/([a-z0-9-]{1,64})$/.exec(url.pathname);
        if (similar && req.method === 'GET') {
          return withRegion(pool, principal.region, async client => ({ transcriptId: similar[1], neighbours: (await client.query(`SELECT b.transcript_id, round((a.embedding <=> b.embedding)::numeric, 6)::float AS distance
            FROM transcript_embeddings a JOIN transcript_embeddings b ON true WHERE a.transcript_id = $1 ORDER BY a.embedding <=> b.embedding, b.transcript_id LIMIT 5`, [similar[1]])).rows }),
          { statementTimeoutMs: config.statementTimeoutMs }).catch(error => { throw mapDatabaseError(error); });
        }
        if (url.pathname === '/api/vector/bad' && req.method === 'POST') {
          const short = `[${Array.from({ length: embeddingDimensions - 1 }, () => 0.01).join(',')}]`;
          const attempt = async sql => withRegion(pool, principal.region, client => client.query(sql, [short]), { statementTimeoutMs: config.statementTimeoutMs })
            .then(() => ({ rejected: false }), error => ({ rejected: true, sqlState: error.code ?? null, message: String(error.message).slice(0, 120) }));
          return { cast: await attempt('SELECT $1::vector(768) AS v'), distance: await attempt('SELECT embedding <-> $1::vector AS d FROM transcript_embeddings LIMIT 1') };
        }
        const route = routes[`${req.method} ${url.pathname}`];
        if (!route) throw new AccessError(404, 'not_found');
        return route(principal, req, correlationId);
      });
      return json(res, 200, { ...body, region: principal.region, correlationId }, { 'x-correlation-id': correlationId });
    } catch (caught) {
      const known = [AccessError, GuardRejection, QueryError, ServiceError].some(type => caught instanceof type) || caught.code === 'model-output-invalid';
      const error = known ? caught : mapDatabaseError(caught);
      const [status, body] = errorBody(error);
      if (status >= 500) log({ event: 'request.failed', correlationId, status, code: error.code ?? null });
      return json(res, status, { ...body, ...(error.generatedSql ? { generatedSql: error.generatedSql } : {}), ...(principal ? { region: principal.region } : {}), correlationId },
        { 'x-correlation-id': correlationId });
    } finally { log({ event: 'request', correlationId, method: req.method, path: url.pathname, status: res.statusCode, ms: Date.now() - started }); }
  });
}
