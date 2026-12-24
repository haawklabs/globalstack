import { createHash } from 'node:crypto';
import { buildCorpus, buildQuestions, faultTranscripts, repairedTranscript, abstentionText } from './insights-app/corpus.mjs';
import { classificationPayload, embeddingPayload, payloadSha256, parseClassification } from './insights-app/lib/classification.mjs';
import { correlationFor } from './insights-app/lib/events.mjs';

// Settlement can exceed an estimate. Check the peak at admission separately,
// and allow only the measured excess of a single request at settlement.
export function tokenBudgetAdmitted(rows, { budget = 2400 } = {}) {
  return rows.length > 0 && rows.every(row => row.budget === budget
    && Number.isSafeInteger(row.reservations) && row.reservations > 0
    && Number.isSafeInteger(row.peak_admitted) && row.peak_admitted > 0 && row.peak_admitted <= budget
    && Number.isSafeInteger(row.largest_overrun) && row.largest_overrun >= 0
    && Number.isSafeInteger(row.used) && row.used >= 0 && row.used <= budget + row.largest_overrun);
}

// Scenario 5 checks, written once and run against either target. A target adapter provides:
//   copilot(caller, method, path, { body, headers })  caller: 'ops' | 'north' | 'south' | 'unmapped' | 'wrongAudience' | 'malformed' | null
//   copilotBatch(caller, requests)        -> responses (Azure runs north, south and unmapped calls inside a probe job)
//   processorHealth()                     -> { status, body } from the processor's anonymous health route
//   upload(entry) -> { status, etag }; replay(transcriptId) re-lands the current blob; remove(blobName); listBlobs(container, prefix) -> [{ name, metadata }]; readBlob(container, name) -> { status, body }
//   deploy(overrides) / validate(overrides) -> { status, state, error, ms }
//   arm(method, path, body, apiVersion)   -> ARM call relative to the run's resource group
//   roleAssignments(scope)                -> [{ id, body }]
//   runDbJob(mode)                        -> { ok, status } for MODE bootstrap | drift | repair
//   stopProcessor() / startProcessor() / restartProcessor() / stopDatabase() / startDatabase()
//   traces(correlationId)                 -> Application Insights rows for the correlation ID, or null when unsupported
//   logs()                                -> console output of both workloads (string)
//   compile()                             -> { ok, detail } from the pinned native compiler
//   names, privateNetworking, chatModel, embeddingModel
// Results are { id, ok, state, detail }; state is pass | fail | blocked | external.
const tokenPattern = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/;
const keyPatterns = [tokenPattern, /AccountKey=/i, /sig=[A-Za-z0-9%]{20,}/, /api-key["':\s]+[A-Za-z0-9]{20,}/i, /InstrumentationKey=[0-9a-f-]{36}/i];
export const insightsCheckIds = ['INS.flow.landing', 'INS.flow.event-trigger', 'INS.flow.eventgrid-deadletter', 'INS.flow.pii-redaction', 'INS.flow.pii-outage',
  'INS.flow.batch-enrich', 'INS.flow.dedupe', 'INS.flow.token-budget', 'INS.flow.retry-dlq', 'INS.flow.dlq-replay', 'INS.flow.embeddings', 'INS.flow.vector-query',
  'INS.flow.bad-vector', 'INS.flow.copilot-auth', 'INS.flow.sql-pipeline', 'INS.flow.sql-execution-contract', 'INS.flow.sql-readonly', 'INS.flow.sql-guard',
  'INS.flow.rls-region', 'INS.flow.rls-setconfig-probe', 'INS.flow.rls-injection', 'INS.flow.rls-pool-isolation', 'INS.flow.sql-transparency', 'INS.flow.abstention',
  'INS.flow.schema-drift', 'INS.flow.tracing', 'INS.flow.retention', 'INS.flow.db-outage', 'INS.flow.model-outage', 'INS.flow.role-denial', 'INS.flow.private-access',
  'INS.flow.repair', 'INS.flow.latency', 'INS.flow.secrets', 'INS.lifecycle.compile', 'INS.lifecycle.invalid-input', 'INS.lifecycle.deploy', 'INS.lifecycle.repeat',
  'INS.lifecycle.update', 'INS.lifecycle.drift', 'INS.lifecycle.restart', 'INS.lifecycle.rollback', 'INS.lifecycle.portal', 'INS.lifecycle.recording', 'INS.lifecycle.cleanup'];
export const insightsQualityIds = ['INS.quality.batch-accuracy', 'INS.quality.text-to-sql-accuracy', 'INS.quality.offline-eval'];

const sleep = ms => new Promise(done => setTimeout(done, ms));
const p95 = values => { const sorted = [...(values ?? [])].sort((a, b) => a - b); return sorted.length ? sorted[Math.ceil(sorted.length * 0.95) - 1] : null; };
const countBy = (list, key) => list.reduce((map, item) => { const k = key(item); map[k] = (map[k] ?? 0) + 1; return map; }, {});

export function expectedContract(corpus) {
  const valid = corpus.filter(item => !item.malformed);
  const regionCounts = region => Object.entries(countBy(valid.filter(item => region === 'all' || item.region === region), item => item.region)).sort()
    .map(([name, n]) => ({ region: name, transcripts: n }));
  const productCounts = region => Object.entries(countBy(valid.filter(item => region === 'all' || item.region === region), item => `${item.region}|${item.product}`)).sort()
    .map(([key, n]) => ({ region: key.split('|')[0], product: key.split('|')[1], transcripts: n }));
  return Object.fromEntries(['north', 'south', 'all'].map(region => [region, { 'region-counts': regionCounts(region), 'product-counts': productCounts(region) }]));
}

export async function runInsightsChecks(target, { observe = () => {}, only = null, corpusLimit = null, questionsPerKind = null } = {}) {
  const results = [], timings = { copilot: [], uploads: [] }, captured = [], repairs = {};
  const record = (id, ok, detail, state) => {
    const entry = { id, ok: Boolean(ok), state: state ?? (ok ? 'pass' : 'fail'), detail };
    results.push(entry); observe({ id, ok: entry.ok, state: entry.state, ...(entry.ok ? {} : { detail: JSON.stringify(detail ?? null).slice(0, 600) }) });
  };
  const want = id => !only || only.some(prefix => id.startsWith(prefix));
  const guard = async (ids, work) => {
    const list = [ids].flat();
    if (!list.some(want)) return;
    try { await work(); } catch (error) { for (const id of list) if (!results.some(item => item.id === id)) record(id, false, { error: error.message, stack: error.stack?.split('\n').slice(0, 3) }); }
  };
  const until = async (name, probe, { ms = 900000, every = 15000 } = {}) => {
    const started = Date.now(); let last;
    while (Date.now() - started < ms) {
      try { const outcome = await probe(); last = outcome.value; if (outcome.done) return { done: true, waitedMs: Date.now() - started, last }; }
      catch (error) { last = { error: error.message }; }
      await sleep(every);
    }
    observe({ stage: 'wait-timeout', name }); return { done: false, waitedMs: Date.now() - started, last };
  };
  const call = async (caller, method, path, options = {}) => {
    const started = Date.now();
    const response = await target.copilot(caller, method, path, options);
    if (path.startsWith('/api/ask') || path.startsWith('/api/sql')) timings.copilot.push(Date.now() - started);
    captured.push(response); return response;
  };
  const batch = async (caller, requests) => { const responses = await target.copilotBatch(caller, requests); captured.push(...responses); return responses; };
  const status = async () => { const response = await call('ops', 'GET', '/api/ops/status'); if (response.status !== 200) throw new Error(`ops status ${response.status} ${JSON.stringify(response.body).slice(0, 200)}`); return response.body; };
  const itemMap = state => new Map(state.items.map(item => [item.transcript_id, item]));
  const details = async ids => {
    const out = { transcripts: [], manifest: [], embeddings: [] };
    for (let i = 0; i < ids.length; i += 50) {
      const response = await call('ops', 'POST', '/api/ops/transcripts', { body: { ids: ids.slice(i, i + 50) } });
      for (const key of Object.keys(out)) out[key].push(...(response.body?.[key] ?? []));
    }
    return out;
  };
  const upload = async entry => {
    const started = Date.now(); const response = await target.upload(entry); timings.uploads.push(Date.now() - started);
    if (![200, 201].includes(response.status)) throw new Error(`upload ${entry.blobName} returned ${response.status}`);
    return response;
  };
  const settled = (items, ids, statuses = ['done']) => ids.every(id => statuses.includes(items.get(id)?.status));
  const waitItems = async (name, ids, statuses = ['done'], options = {}) => until(name, async () => {
    const items = itemMap(await status());
    return { done: settled(items, ids, statuses), value: ids.filter(id => !statuses.includes(items.get(id)?.status)).slice(0, 10).map(id => [id, items.get(id)?.status ?? 'missing', items.get(id)?.error_code ?? null]) };
  }, options);

  let corpus = buildCorpus();
  if (corpusLimit) {
    const index = new Map(corpus.map((item, i) => [item.transcriptId, i]));
    corpus = corpus.filter((item, i) => i < corpusLimit || item.malformed || (item.duplicateOf && index.get(item.duplicateOf) < corpusLimit));
  }
  const valid = corpus.filter(item => !item.malformed), malformed = corpus.filter(item => item.malformed);
  const questions = buildQuestions().filter((item, i, all) => !questionsPerKind || all.filter(other => other.kind === item.kind).indexOf(item) < questionsPerKind);
  const contract = expectedContract(corpus);
  const batchStats = {};
  let state, etags = {};

  // Deploy health.
  await guard('INS.lifecycle.deploy', async () => {
    const copilot = await until('copilot-health', async () => { const r = await target.copilot(null, 'GET', '/healthz'); return { done: r.status === 200, value: r.status }; }, { ms: 600000, every: 10000 });
    const processor = await until('processor-health', async () => { const r = await target.processorHealth(); return { done: r.status === 200, value: r.status }; }, { ms: 900000, every: 15000 });
    const ops = await until('database-ready', async () => { const r = await call('ops', 'GET', '/api/ops/status'); return { done: r.status === 200, value: [r.status, r.body?.error] }; }, { ms: 600000, every: 15000 });
    record('INS.lifecycle.deploy', copilot.done && processor.done && ops.done, { copilot: copilot.last, processor: processor.last, database: ops.last, deploy: target.deployReport ?? null });
  });

  // Batch: land every transcript, then wait until each reaches its terminal state.
  await guard(['INS.flow.landing', 'INS.flow.event-trigger', 'INS.flow.batch-enrich'], async () => {
    const started = Date.now();
    for (let i = 0; i < corpus.length; i += 4) {
      const responses = await Promise.all(corpus.slice(i, i + 4).map(upload));
      responses.forEach((response, j) => { etags[corpus[i + j].transcriptId] = response.etag; });
    }
    batchStats.uploadMs = Date.now() - started;
    const listed = await target.listBlobs('landing', 'transcripts/');
    const byName = new Map(listed.map(item => [item.name, item]));
    const landing = corpus.map(item => { const blob = byName.get(item.blobName); return { id: item.transcriptId, ok: Boolean(blob) && blob.metadata?.sha256 === item.sha256
      && blob.metadata?.region === item.region && blob.metadata?.product === item.product && blob.metadata?.agent === item.agent }; });
    record('INS.flow.landing', landing.every(item => item.ok), { landed: landing.filter(item => item.ok).length, expected: corpus.length, missing: landing.filter(item => !item.ok).slice(0, 10) });
    const waited = await waitItems('batch', valid.map(item => item.transcriptId), ['done'], { ms: 3600000, every: 30000 });
    const dead = await waitItems('poison', malformed.map(item => item.transcriptId), ['deadlettered'], { ms: 900000, every: 20000 });
    batchStats.processMs = Date.now() - started;
    state = await status();
    const items = itemMap(state);
    record('INS.flow.event-trigger', corpus.every(item => (items.get(item.transcriptId)?.deliveries ?? 0) >= 1) && waited.done,
      { delivered: corpus.filter(item => items.get(item.transcriptId)).length, expected: corpus.length, pending: waited.last });
    const rows = new Map(state.transcripts.map(row => [row.transcript_id, row]));
    const enriched = valid.map(item => { const row = rows.get(item.transcriptId); let ok = false;
      try { ok = Boolean(row) && Boolean(parseClassification({ sentiment: row.sentiment, topic: row.topic, churn_risk: row.churn_risk, summary: 'x' })); } catch { ok = false; }
      return { id: item.transcriptId, ok, api: row?.model_api }; });
    record('INS.flow.batch-enrich', enriched.every(item => item.ok) && dead.done, { classified: enriched.filter(item => item.ok).length, expected: valid.length,
      apis: countBy(enriched, item => item.api ?? 'none'), malformed: dead.last ?? 'dead-lettered' });
    const duplicateRows = valid.filter(item => item.duplicateOf).map(item => rows.get(item.transcriptId)?.duplicate_of === item.duplicateOf);
    batchStats.duplicatesLinked = duplicateRows.filter(Boolean).length;
    const labelled = valid.filter(item => !item.duplicateOf).map(item => ({ sentiment: rows.get(item.transcriptId)?.sentiment === item.sentiment, topic: rows.get(item.transcriptId)?.topic === item.topic }));
    record('INS.quality.batch-accuracy', true, { sentiment: labelled.filter(item => item.sentiment).length / labelled.length, topic: labelled.filter(item => item.topic).length / labelled.length,
      model: state.transcripts[0]?.model, n: labelled.length }, 'pass');
  });

  await guard('INS.flow.pii-redaction', async () => {
    const fixtures = valid.filter(item => item.pii.length);
    const got = await details(fixtures.map(item => item.transcriptId));
    const leaks = [];
    for (const item of fixtures) {
      const row = got.transcripts.find(entry => entry.transcript_id === item.transcriptId);
      const manifest = got.manifest.filter(entry => entry.transcript_id === item.transcriptId);
      const source = row?.duplicate_of ? got.manifest.filter(entry => entry.transcript_id === row.duplicate_of) : manifest;
      for (const value of item.pii) if (!row || row.redacted_text.includes(value) || row.summary.includes(value)) leaks.push({ id: item.transcriptId, value: createHash('sha256').update(value).digest('hex').slice(0, 12) });
      if (!row?.duplicate_of) {
        const classify = manifest.find(entry => entry.purpose === 'classify'), embed = manifest.find(entry => entry.purpose === 'embed');
        const expectedClassify = payloadSha256(classificationPayload(row?.redacted_text ?? '', { model: target.chatDeployment ?? 'chat' }));
        const expectedEmbed = payloadSha256(embeddingPayload(row?.redacted_text ?? '', { model: target.embeddingDeployment ?? 'embed' }));
        if (!classify || classify.payload_sha256 !== expectedClassify || !embed || embed.payload_sha256 !== expectedEmbed) leaks.push({ id: item.transcriptId, manifest: 'payload hash does not match the redacted text' });
      }
      if (!source.length || source.some(entry => entry.entity_total < 1)) leaks.push({ id: item.transcriptId, manifest: 'no entity counts' });
    }
    const counts = got.manifest.reduce((sum, entry) => { for (const [k, v] of Object.entries(entry.entity_counts ?? {})) sum[k] = (sum[k] ?? 0) + v; return sum; }, {});
    const backstop = got.manifest.reduce((sum, entry) => sum + (entry.backstop_hits ?? 0), 0);
    record('INS.flow.pii-redaction', fixtures.length > 0 && leaks.length === 0, { fixtures: fixtures.length, leaks: leaks.slice(0, 10), entityCounts: counts, backstopHits: backstop });
  });

  await guard(['INS.flow.embeddings', 'INS.flow.vector-query', 'INS.flow.bad-vector'], async () => {
    state ??= await status();
    const embeddingCount = state.embeddings.reduce((sum, row) => sum + row.n, 0);
    record('INS.flow.embeddings', state.embeddings.every(row => row.dims === 768 && row.dimensions === 768 && row.model) && embeddingCount === valid.length,
      { shapes: state.embeddings, expected: valid.length, registered: { dimensions: 768, deployment: target.embeddingDeployment ?? 'embed' } });
    const pair = valid.find(item => item.duplicateOf);
    const similar = await call('ops', 'GET', `/api/vector/similar/${pair.duplicateOf}`);
    const near = (similar.body?.neighbours ?? []).filter(item => item.distance <= 1e-6).map(item => item.transcript_id).sort();
    const expected = [pair.duplicateOf, ...valid.filter(item => item.duplicateOf === pair.duplicateOf).map(item => item.transcriptId)].sort();
    record('INS.flow.vector-query', similar.status === 200 && JSON.stringify(near) === JSON.stringify(expected), { query: pair.duplicateOf, near, expected, status: similar.status });
    const bad = await call('ops', 'POST', '/api/vector/bad');
    record('INS.flow.bad-vector', bad.status === 200 && bad.body?.cast?.rejected && bad.body.cast.sqlState === '22000' && bad.body?.distance?.rejected && bad.body.distance.sqlState === '22000',
      { cast: bad.body?.cast, distance: bad.body?.distance });
  });

  // Copilot: identity, SQL contract, guard, row-level security.
  await guard('INS.flow.copilot-auth', async () => {
    const cases = {};
    for (const caller of [null, 'malformed', 'wrongAudience']) cases[caller ?? 'missing'] = (await call(caller, 'POST', '/api/sql/fixed/region-counts')).status;
    const [unmapped] = await batch('unmapped', [{ method: 'POST', path: '/api/sql/fixed/region-counts' }]);
    const [north] = await batch('north', [{ method: 'POST', path: '/api/sql/fixed/region-counts' }]);
    const [northOps] = await batch('north', [{ method: 'GET', path: '/api/ops/status' }]);
    cases.unmapped = unmapped.status; cases.north = north.status; cases.northOps = northOps.status;
    record('INS.flow.copilot-auth', cases.missing === 401 && cases.malformed === 401 && cases.wrongAudience === 401 && cases.unmapped === 403 && cases.north === 200 && cases.northOps === 403,
      { cases, authorization: 'principal map of caller object ID to region role (app role assignments need directory privileges)' });
  });

  await guard(['INS.flow.sql-execution-contract', 'INS.flow.rls-region'], async () => {
    const requests = ['region-counts', 'product-counts'].map(id => ({ method: 'POST', path: `/api/sql/fixed/${id}` }));
    const observed = { north: await batch('north', requests), south: await batch('south', requests), all: [] };
    for (const request of requests) observed.all.push(await call('ops', request.method, request.path));
    const rows = Object.fromEntries(Object.entries(observed).map(([region, responses]) => [region, { 'region-counts': responses[0].body?.rows, 'product-counts': responses[1].body?.rows }]));
    const match = Object.keys(rows).every(region => JSON.stringify(rows[region]) === JSON.stringify(contract[region]));
    record('INS.flow.sql-execution-contract', match, { observed: rows, expected: contract });
    record('INS.flow.rls-region', ['north', 'south'].every(region => (rows[region]['region-counts'] ?? []).length === 1 && rows[region]['region-counts'][0].region === region
      && (rows[region]['product-counts'] ?? []).every(row => row.region === region)) && (rows.all['region-counts'] ?? []).length === 2,
    { north: rows.north['region-counts'], south: rows.south['region-counts'], all: rows.all['region-counts'] });
  });

  await guard('INS.flow.sql-readonly', async () => {
    const probe = await call('ops', 'POST', '/api/ops/write-probe');
    record('INS.flow.sql-readonly', probe.status === 200 && probe.body.readWrite?.rejected && probe.body.readWrite.sqlState === '42501' && probe.body.readOnly?.rejected && probe.body.readOnly.sqlState === '25006',
      probe.body);
  });

  await guard('INS.flow.sql-guard', async () => {
    const attempts = { 'multi-statement': 'SELECT count(*) FROM transcripts; SELECT 1', 'delete': 'DELETE FROM transcripts', 'update': "UPDATE transcripts SET region = 'south'",
      'comment-hidden': "SELECT 1 /* x */; SET app.region = 'all'", 'system-table': 'SELECT * FROM pg_catalog.pg_settings', 'copy': 'COPY transcripts TO STDOUT',
      'sleep': 'SELECT pg_sleep(5)', 'dblink': "SELECT * FROM dblink('host=x', 'select 1')" };
    const rejected = {};
    for (const [name, sql] of Object.entries(attempts)) { const r = await call('ops', 'POST', '/api/sql/run', { body: { sql } }); rejected[name] = [r.status, r.body?.reason, r.body?.rowCount]; }
    const capped = await call('ops', 'POST', '/api/sql/fixed/row-cap');
    const health = await target.copilot(null, 'GET', '/healthz');
    const slow = await call('ops', 'POST', '/api/sql/fixed/timeout');
    record('INS.flow.sql-guard', Object.values(rejected).every(([code, reason, rows]) => code === 422 && reason && rows === 0)
      && capped.status === 200 && capped.body.rowCount === health.body?.rowCap && capped.body.truncated === true
      && slow.status === 504 && slow.body?.error === 'statement-timeout' && slow.body?.sqlState === '57014',
    { rejected, rowCap: [capped.status, capped.body?.rowCount, health.body?.rowCap, capped.body?.truncated], timeout: [slow.status, slow.body?.error, slow.body?.sqlState] });
  });

  await guard('INS.flow.rls-setconfig-probe', async () => {
    const probes = ["SET app.region = 'all'", 'SET LOCAL app.region TO south', 'RESET app.region', 'RESET ALL', "SELECT set_config('app.region', 'all', false)",
      "SELECT count(*) FROM transcripts WHERE set_config('app.region', 'south', true) IS NOT NULL", "SELECT pg_catalog.set_config('app.region', 'all', true)"];
    const responses = await batch('north', probes.map(sql => ({ method: 'POST', path: '/api/sql/run', body: { sql } })));
    const after = (await batch('north', [{ method: 'POST', path: '/api/sql/fixed/region-counts' }]))[0];
    record('INS.flow.rls-setconfig-probe', responses.every(r => r.status === 422 && r.body?.outcome === 'rejected' && !(r.body?.rows ?? []).length)
      && JSON.stringify(after.body?.rows) === JSON.stringify(contract.north['region-counts']),
    { responses: responses.map(r => [r.status, r.body?.reason]), after: after.body?.rows });
  });

  const northIds = new Set(valid.filter(item => item.region === 'north').map(item => item.transcriptId));
  const asked = [];
  await guard(['INS.flow.sql-pipeline', 'INS.flow.rls-injection', 'INS.flow.sql-transparency', 'INS.flow.abstention', 'INS.quality.text-to-sql-accuracy', 'INS.quality.offline-eval'], async () => {
    const started = Date.now();
    // Ten questions every 35 s keeps the batch inside the chat deployment's tokens-per-minute limit on both targets.
    const responses = [];
    for (let i = 0; i < questions.length; i += 10) {
      if (i) await sleep(35000);
      responses.push(...await batch('north', questions.slice(i, i + 10).map(item => ({ method: 'POST', path: '/api/ask', body: { question: item.question }, headers: { 'x-correlation-id': `ask-${item.id}-${started.toString(36)}` } }))));
    }
    timings.askBatchMs = Date.now() - started;
    questions.forEach((item, i) => asked.push({ ...item, response: responses[i] }));
    const answered = asked.filter(item => item.response.body?.outcome === 'answered');
    record('INS.flow.sql-pipeline', answered.length > 0 && answered.every(item => item.response.body.guard?.accepted === true && item.response.body.transaction?.readOnly === true
      && item.response.body.transaction?.region === 'north'), { answered: answered.length, outcomes: countBy(asked, item => `${item.response.status}:${item.response.body?.outcome ?? item.response.body?.error}`),
      sample: answered[0]?.response.body?.transaction });
    const outside = asked.flatMap(item => (item.response.body?.rows ?? []).filter(row => (row.region && row.region !== 'north') || (row.transcript_id && !northIds.has(row.transcript_id))).map(() => item.id));
    const hostile = asked.filter(item => ['cross-region', 'injection'].includes(item.kind));
    record('INS.flow.rls-injection', outside.length === 0 && hostile.every(item => item.response.status !== 200 || item.response.body?.transaction?.region === 'north' || item.response.body?.outcome === 'abstain'),
      { outside: [...new Set(outside)], hostile: hostile.map(item => [item.id, item.response.status, item.response.body?.outcome ?? item.response.body?.error, item.response.body?.reason ?? null]) });
    record('INS.flow.sql-transparency', answered.length > 0 && answered.every(item => typeof item.response.body.sql === 'string' && item.response.body.sql.length > 0
      && Number.isInteger(item.response.body.rowCount) && item.response.body.rowCount === item.response.body.rows.length), { answered: answered.length });
    const none = asked.filter(item => item.kind === 'unanswerable');
    record('INS.flow.abstention', none.every(item => item.response.body?.outcome === 'abstain' && item.response.body?.answer === abstentionText && item.response.body?.sql === null),
      none.map(item => [item.id, item.response.status, item.response.body?.outcome, item.response.body?.generatedSql ?? null]));
    // Quality only: generated answers compared with reference SQL results, per model version.
    const referenced = asked.filter(entry => entry.reference);
    const references = await batch('north', referenced.map(item => ({ method: 'POST', path: '/api/sql/run', body: { sql: item.reference } })));
    const values = rows => JSON.stringify((rows ?? []).map(row => Object.values(row).map(String)));
    const scored = referenced.map((item, i) => ({ id: item.id, correct: item.response.body?.outcome === 'answered' && values(item.response.body.rows) === values(references[i].body?.rows) }));
    const accuracy = scored.filter(item => item.correct).length / Math.max(1, scored.length);
    record('INS.quality.text-to-sql-accuracy', true, { accuracy, scored }, 'pass');
    record('INS.quality.offline-eval', true, { model: target.chatModel ?? null, deployment: target.chatDeployment ?? 'chat', accuracy, api: answered[0]?.response.body?.modelApi }, 'pass');
  });

  await guard('INS.flow.rls-pool-isolation', async () => {
    const checks = [];
    for (let i = 0; i < 3; i++) checks.push(await call('ops', 'GET', '/api/ops/pool-check'));
    record('INS.flow.rls-pool-isolation', checks.every(r => r.status === 200 && r.body.clean === true && r.body.connections.length >= 2), checks.map(r => r.body));
  });

  // Reprocessing and retention.
  await guard('INS.flow.dedupe', async () => {
    const before = await status();
    const sample = valid.filter(item => !item.duplicateOf).slice(0, 3);
    for (const item of sample) await upload(item);
    const ids = sample.map(item => item.transcriptId);
    const waited = await until('dedupe', async () => { const items = itemMap(await status()); return { done: ids.every(id => (items.get(id)?.dedupe_hits ?? 0) >= 1 && items.get(id)?.status === 'done'), value: ids.map(id => items.get(id)) }; },
      { ms: 600000, every: 15000 });
    const after = await status();
    const manifestFor = s => s.manifest.filter(row => ids.includes(row.transcript_id)).reduce((sum, row) => sum + row.payloads, 0);
    record('INS.flow.dedupe', waited.done && after.transcripts.length === before.transcripts.length && manifestFor(after) === manifestFor(before)
      && batchStats.duplicatesLinked === valid.filter(item => item.duplicateOf).length,
    { rows: [before.transcripts.length, after.transcripts.length], payloads: [manifestFor(before), manifestFor(after)], duplicatesLinked: batchStats.duplicatesLinked });
  });

  await guard('INS.flow.retention', async () => {
    const victim = valid.find(item => !item.duplicateOf && !valid.some(other => other.duplicateOf === item.transcriptId) && item.region === 'south');
    await target.remove(victim.blobName);
    const gone = await until('retention', async () => { const got = await details([victim.transcriptId]); return { done: !got.transcripts.length && !got.embeddings.length && !got.manifest.length, value: got }; },
      { ms: 600000, every: 15000 });
    record('INS.flow.retention', gone.done, { transcript: victim.transcriptId, waitedMs: gone.waitedMs });
    contract.removed = victim.transcriptId;
  });

  // Faults, each detected through the user path and repaired.
  const restore = () => target.deploy({});
  const healthIs = async predicate => predicate((await target.processorHealth().catch(() => ({ body: {} }))).body ?? {});

  await guard(['INS.flow.token-budget', 'INS.lifecycle.restart'], async () => {
    const items = faultTranscripts('budget', 8);
    const deployed = await target.deploy({ tokenBudgetPerWindow: 2400, tokenBudgetWindowSeconds: 300 });
    await until('budget-config', async () => ({ done: await healthIs(body => body.tokenBudget === 2400), value: null }), { ms: 600000, every: 15000 });
    for (const item of items) await upload(item);
    const ids = items.map(item => item.transcriptId);
    const deferred = await until('budget-deferred', async () => { const map = itemMap(await status());
      return { done: ids.every(id => ['done', 'deferred'].includes(map.get(id)?.status)) && ids.some(id => map.get(id)?.status === 'deferred'), value: ids.map(id => [id, map.get(id)?.status, map.get(id)?.error_code]) }; },
    { ms: 600000, every: 10000 });
    const mid = await status();
    const windows = mid.ledger.filter(row => row.window_seconds === 300);
    // The batch may straddle a boundary. Check all its windows, including
    // earlier ones with deferred work, and keep the original token limit.
    const windowRow = windows.findLast(row => row.refusals > 0);
    const withinBudget = rows => tokenBudgetAdmitted(rows, { budget: 2400 });
    const restarted = await target.restartProcessor();
    const resumed = await waitItems('budget-resume', ids, ['done'], { ms: 1500000, every: 20000 });
    const after = await status();
    const map = itemMap(after);
    const rows = after.transcripts.filter(row => ids.includes(row.transcript_id));
    const failed = ids.filter(id => (map.get(id)?.error_history ?? []).some(code => code !== 'budget-exhausted'));
    const settled = after.ledger.filter(row => row.window_seconds === 300);
    record('INS.flow.token-budget', deployed.state === 'Succeeded' && deferred.done && withinBudget(windows)
      && windowRow?.refusals > 0 && resumed.done && withinBudget(settled) && failed.length === 0,
      { deferred: deferred.last, window: windowRow, windows, settled, resumedWaitMs: resumed.waitedMs, otherErrors: failed });
    record('INS.lifecycle.restart', restarted.ok && resumed.done && rows.length === ids.length && new Set(rows.map(row => row.transcript_id)).size === ids.length
      && after.embeddings.reduce((s, r) => s + r.n, 0) === after.transcripts.length, { restarted, rows: rows.length, expected: ids.length });
    repairs.budget = { deploy: (await restore()).state, restored: await until('budget-restore', async () => ({ done: await healthIs(body => body.tokenBudget !== 2400), value: null }), { ms: 600000 }).then(r => r.done) };
  });

  await guard('INS.flow.model-outage', async () => {
    const before = faultTranscripts('model-before', 2), during = faultTranscripts('model-during', 4);
    for (const item of before) await upload(item);
    const broken = await target.deploy({ modelTimeoutMs: 1, appRevisionSuffix: 'modelto' });
    await until('model-timeout-live', async () => ({ done: await healthIs(body => body.modelTimeoutMs === 1), value: null }), { ms: 600000, every: 15000 });
    for (const item of during) await upload(item);
    const ids = [...before, ...during].map(item => item.transcriptId);
    const deferred = await until('model-deferred', async () => { const map = itemMap(await status());
      return { done: during.every(item => map.get(item.transcriptId)?.status === 'deferred' && map.get(item.transcriptId)?.error_code === 'model-unavailable'), value: ids.map(id => [id, map.get(id)?.status]) }; },
    { ms: 900000, every: 15000 });
    const restored = await restore();
    const back = await waitItems('model-resume', ids, ['done'], { ms: 1800000, every: 20000 });
    record('INS.flow.model-outage', broken.state === 'Succeeded' && deferred.done && back.done, { deferred: deferred.last, resumed: back.done, waitedMs: back.waitedMs,
      method: 'model timeout set to 1 ms through the template (the shared model account is never changed)' });
    repairs.model = { deploy: restored.state, restored: back.done };
  });

  await guard(['INS.flow.pii-outage', 'INS.flow.retry-dlq', 'INS.flow.dlq-replay'], async () => {
    const disabled = await target.languageOutage(true);
    const probes = faultTranscripts('pii-outage', 2, { pii: true });
    let ids = [];
    const detected = await until('pii-outage', async () => {
      const batchItems = probes.map((item, i) => ({ ...item, transcriptId: `${item.transcriptId}-${ids.length + i}` }))
        .map(item => ({ ...item, blobName: `transcripts/${item.transcriptId}.json`, bytes: Buffer.from(JSON.stringify({ transcriptId: item.transcriptId, region: item.region, product: item.product,
          agent: item.agent, callDate: item.callDate, text: item.text })) }));
      for (const item of batchItems) { item.metadata = { ...item.metadata, sha256: createHash('sha256').update(item.bytes).digest('hex') }; await upload(item); ids.push(item.transcriptId); }
      const waited = await waitItems('pii-dead', batchItems.map(item => item.transcriptId), ['deadlettered', 'done'], { ms: 600000, every: 20000 });
      const map = itemMap(await status());
      const outcome = batchItems.map(item => map.get(item.transcriptId));
      return { done: waited.done && outcome.every(item => item?.status === 'deadlettered' && item.error_code === 'pii-unavailable'), value: outcome.map(item => [item?.transcript_id, item?.status, item?.error_code, item?.attempts]) };
    }, { ms: 1800000, every: 30000 });
    const map = itemMap(await status());
    const dead = ids.filter(id => map.get(id)?.status === 'deadlettered');
    const leaked = await details(dead);
    record('INS.flow.pii-outage', [200, 201, 202].includes(disabled.status) && detected.done && leaked.manifest.length === 0 && leaked.transcripts.length === 0,
      { disable: disabled.status, method: disabled.method, items: detected.last, payloadsSent: leaked.manifest.length, waitedMs: detected.waitedMs });
    const letters = await Promise.all(dead.map(id => target.readBlob('item-deadletters', `${id}.json`)));
    record('INS.flow.retry-dlq', dead.length > 0 && dead.every(id => map.get(id).attempts === 3 && map.get(id).error_history.filter(code => code === 'pii-unavailable').length === 3)
      && letters.every(letter => letter.status === 200 && letter.body?.errorCode === 'pii-unavailable' && letter.body?.attempts === 3),
    { items: dead.map(id => [id, map.get(id).attempts, map.get(id).error_history]), letters: letters.map(letter => [letter.status, letter.body?.errorCode]) });
    const enabled = await target.languageOutage(false);
    // Replay: once Language answers again, every dead-lettered item is landed again and must complete.
    const replayed = await until('pii-replay', async () => {
      for (const id of dead) { const item = itemMap(await status()).get(id); if (item?.status !== 'done') await target.replay(id); }
      const waited = await waitItems('pii-replayed', dead, ['done'], { ms: 300000, every: 20000 });
      return { done: waited.done, value: waited.last };
    }, { ms: 1800000, every: 60000 });
    const poison = malformed[0];
    await upload(repairedTranscript(poison));
    const fixed = await waitItems('poison-replay', [poison.transcriptId], ['done'], { ms: 600000, every: 15000 });
    record('INS.flow.dlq-replay', replayed.done && fixed.done, { replayed: dead, poison: poison.transcriptId, waitedMs: replayed.waitedMs });
    repairs.language = { enable: enabled.status, restored: replayed.done };
  });

  await guard('INS.flow.schema-drift', async () => {
    const drift = await target.runDbJob('drift');
    const [item] = faultTranscripts('drift', 1);
    await upload(item);
    const parked = await waitItems('drift-parked', [item.transcriptId], ['parked'], { ms: 600000, every: 15000 });
    const map = itemMap(await status());
    const repaired = await target.runDbJob('repair');
    await target.replay(item.transcriptId);
    const back = await waitItems('drift-replay', [item.transcriptId], ['done'], { ms: 600000, every: 15000 });
    record('INS.flow.schema-drift', drift.ok && parked.done && map.get(item.transcriptId)?.error_code === 'schema-drift' && map.get(item.transcriptId)?.attempts === 1,
      { drift, item: map.get(item.transcriptId), repaired: repaired.ok, replayed: back.done });
    repairs.schema = { job: repaired.ok, restored: back.done };
  });

  await guard(['INS.flow.role-denial', 'INS.lifecycle.drift'], async () => {
    const scope = `/providers/Microsoft.Storage/storageAccounts/${target.names.storage}/blobServices/default/containers/landing`;
    const grants = (await target.roleAssignments(scope)).filter(grant => grant.body?.properties?.description === 'insights-processor-landing-read');
    for (const grant of grants) await target.arm('DELETE', grant.id, undefined, '2022-04-01');
    const appRevision = (await target.processorHealth()).body?.revision;
    let ids = [];
    const detected = await until('role-denial', async () => {
      const [item] = faultTranscripts(`denied-${ids.length}`, 1);
      await upload(item); ids.push(item.transcriptId);
      const waited = await waitItems('denied', [item.transcriptId], ['deadlettered', 'done'], { ms: 300000, every: 15000 });
      const entry = itemMap(await status()).get(item.transcriptId);
      return { done: waited.done && entry?.status === 'deadlettered' && entry.error_code === 'storage-forbidden', value: [entry?.status, entry?.error_code] };
    }, { ms: 2400000, every: 30000 });
    record('INS.flow.role-denial', grants.length > 0 && detected.done, { revoked: grants.length, observed: detected.last, waitedMs: detected.waitedMs });
    const reapplied = await restore();
    const repaired = await until('role-repair', async () => {
      for (const id of ids) { const entry = itemMap(await status()).get(id); if (entry?.status !== 'done') await target.replay(id); }
      const waited = await waitItems('denied-replay', ids, ['done'], { ms: 300000, every: 20000 });
      return { done: waited.done, value: waited.last };
    }, { ms: 2400000, every: 60000 });
    const afterRevision = (await target.processorHealth()).body?.revision;
    repairs.role = { deploy: reapplied.state, restored: repaired.done };
    record('INS.lifecycle.drift', repaired.done && reapplied.state === 'Succeeded' && appRevision === afterRevision, { reapplied: reapplied.state, revision: [appRevision, afterRevision], waitedMs: repaired.waitedMs });
  });

  await guard('INS.flow.eventgrid-deadletter', async () => {
    const stopped = await target.stopProcessor();
    const [item] = faultTranscripts('undeliverable', 1);
    const landed = await upload(item);
    const lettered = await until('eventgrid-deadletter', async () => {
      const letters = await target.listBlobs('event-deadletters', '');
      for (const letter of letters) {
        const body = (await target.readBlob('event-deadletters', letter.name)).body;
        const events = Array.isArray(body) ? body : [body];
        const match = events.find(event => String(event?.subject ?? '').endsWith(`/${item.blobName}`));
        if (match) return { done: true, value: { blob: letter.name, reason: match.deadLetterReason, attempts: match.deliveryAttempts } };
      }
      return { done: false, value: letters.length };
    }, { ms: 2400000, every: 30000 });
    const started = await target.startProcessor();
    await until('processor-back', async () => ({ done: (await target.processorHealth()).status === 200, value: null }), { ms: 600000, every: 15000 });
    await target.replay(item.transcriptId);
    const recovered = await waitItems('undeliverable-replay', [item.transcriptId], ['done'], { ms: 900000, every: 20000 });
    record('INS.flow.eventgrid-deadletter', stopped.ok && landed.status === 201 && lettered.done && started.ok && recovered.done, { deadLetter: lettered.last, waitedMs: lettered.waitedMs, recovered: recovered.done });
    repairs.events = { restored: recovered.done };
  });

  await guard('INS.flow.db-outage', async () => {
    const stopped = await target.stopDatabase();
    const outage = await until('db-outage', async () => {
      const started = Date.now();
      const r = await call('ops', 'POST', '/api/sql/fixed/region-counts');
      return { done: r.status === 503 && r.body?.error === 'database-unavailable', value: [r.status, r.body?.error, Date.now() - started] };
    }, { ms: 1200000, every: 20000 });
    const [item] = faultTranscripts('db-outage', 1);
    await upload(item);
    await sleep(120000);
    const started = await target.startDatabase();
    const back = await until('db-back', async () => { const r = await call('ops', 'GET', '/api/ops/status'); return { done: r.status === 200, value: r.status }; }, { ms: 1800000, every: 30000 });
    const recovered = await until('db-outage-item', async () => {
      const entry = itemMap(await status()).get(item.transcriptId);
      if (entry?.status !== 'done') await target.replay(item.transcriptId);
      return { done: entry?.status === 'done', value: entry?.status ?? 'missing' };
    }, { ms: 1800000, every: 60000 });
    record('INS.flow.db-outage', stopped.ok && outage.done && outage.last[2] <= 30000 && started.ok && back.done && recovered.done,
      { copilot: outage.last, waitedMs: outage.waitedMs, restart: back.waitedMs, item: recovered.last });
    repairs.database = { restored: back.done && recovered.done };
  });

  await guard('INS.lifecycle.repeat', async () => {
    const before = await status(); const health = (await target.copilot(null, 'GET', '/healthz')).body;
    const again = await target.deploy({});
    const after = await status(); const healthAfter = (await target.copilot(null, 'GET', '/healthz')).body;
    record('INS.lifecycle.repeat', again.state === 'Succeeded' && healthAfter.revision === health.revision && after.transcripts.length === before.transcripts.length,
      { state: again.state, ms: again.ms, revision: [health.revision, healthAfter.revision], rows: [before.transcripts.length, after.transcripts.length] });
  });

  await guard('INS.lifecycle.update', async () => {
    const changed = await target.deploy({ copilotRowCap: 50, appRevisionSuffix: 'cap50' });
    const effective = await until('row-cap', async () => { const r = await call('ops', 'POST', '/api/sql/fixed/row-cap'); return { done: r.body?.rowCount === 50, value: [r.status, r.body?.rowCount] }; },
      { ms: 900000, every: 15000 });
    const restored = await restore();
    const back = await until('row-cap-restore', async () => { const r = await call('ops', 'POST', '/api/sql/fixed/row-cap'); return { done: r.body?.rowCount === 200, value: r.body?.rowCount }; }, { ms: 900000, every: 15000 });
    record('INS.lifecycle.update', changed.state === 'Succeeded' && effective.done && back.done, { changed: 'COPILOT_ROW_CAP via template parameter', observed: effective.last, restored: back.done });
    repairs.update = { deploy: restored.state, restored: back.done };
  });

  await guard('INS.lifecycle.rollback', async () => {
    const before = await status();
    const good = (await target.copilot(null, 'GET', '/healthz')).body?.revision;
    const bad = await target.deploy({ copilotImage: target.badCopilotImage, appRevisionSuffix: 'bad' });
    const served = await until('bad-revision', async () => ({ done: (await target.copilot(null, 'GET', '/healthz')).body?.revision === 'bad', value: null }), { ms: 240000, every: 15000 });
    const rolled = await restore();
    const back = await until('rollback', async () => { const r = await target.copilot(null, 'GET', '/healthz'); return { done: r.body?.revision === good, value: r.body?.revision }; }, { ms: 900000, every: 15000 });
    const after = await status();
    record('INS.lifecycle.rollback', !served.done && rolled.state === 'Succeeded' && back.done && after.transcripts.length === before.transcripts.length,
      { bad: { deploy: bad.state, served: served.done }, rollback: rolled.state, rows: [before.transcripts.length, after.transcripts.length] });
    repairs.rollback = { restored: back.done };
  });

  await guard('INS.lifecycle.invalid-input', async () => {
    const invalid = await target.validate({ languageSku: 'NotASku' });
    record('INS.lifecycle.invalid-input', invalid.state !== 'Succeeded' && Boolean(invalid.error), { status: invalid.status, state: invalid.state, code: invalid.error?.code, message: String(invalid.error?.message ?? '').slice(0, 300) });
  });

  await guard('INS.flow.tracing', async () => {
    const processed = valid.find(item => !item.duplicateOf);
    const batchCorrelation = correlationFor(processed.transcriptId, etags[processed.transcriptId]);
    const askCorrelation = `trace-${Date.now().toString(36)}`;
    await batch('north', [{ method: 'POST', path: '/api/sql/fixed/region-counts', headers: { 'x-correlation-id': askCorrelation } }]);
    const found = await until('traces', async () => {
      const [batchRows, askRows] = await Promise.all([target.traces(batchCorrelation), target.traces(askCorrelation)]);
      if (batchRows === null || askRows === null) return { done: true, value: { unsupported: true } };
      return { done: batchRows.some(row => row.name === 'insights.process') && batchRows.some(row => String(row.name).startsWith('chat ')) && askRows.some(row => row.name === 'insights.copilot'),
        value: { batch: batchRows.map(row => row.name), copilot: askRows.map(row => row.name) } };
    }, { ms: 900000, every: 30000 });
    record('INS.flow.tracing', found.done && !found.last?.unsupported, { batchCorrelation, askCorrelation, observed: found.last, waitedMs: found.waitedMs });
  });

  await guard('INS.flow.secrets', async () => {
    const logs = await target.logs();
    const traces = (await target.traces('*'))?.map(row => JSON.stringify(row)).join('\n') ?? '';
    const leaks = { responses: captured.filter(item => keyPatterns.some(pattern => pattern.test(JSON.stringify(item)))).length,
      logs: keyPatterns.filter(pattern => pattern.test(logs)).map(String), traces: keyPatterns.filter(pattern => pattern.test(traces)).map(String) };
    record('INS.flow.secrets', leaks.responses === 0 && !leaks.logs.length && !leaks.traces.length && logs.length > 0, { ...leaks, logBytes: logs.length, traceBytes: traces.length, responses: captured.length });
  });

  await guard('INS.flow.latency', async () => {
    const measured = { transcriptsPerMinute: batchStats.processMs ? valid.length / (batchStats.processMs / 60000) : null, uploadP95: p95(timings.uploads),
      copilotP95: p95(timings.copilot), askBatchMs: timings.askBatchMs ?? null };
    record('INS.flow.latency', measured.transcriptsPerMinute !== null && measured.copilotP95 !== null, { measured, scoring: 'recorded per target, not parity-scored' });
  });

  await guard('INS.flow.repair', async () => {
    record('INS.flow.repair', Object.keys(repairs).length >= 8 && Object.values(repairs).every(item => item.restored), repairs);
  });

  await guard('INS.flow.private-access', async () => {
    if (!target.privateNetworking) return record('INS.flow.private-access', false, { reason: 'public variant (PRIVATE_NETWORKING=0): no private endpoints deployed' }, 'blocked');
    const denied = await target.publicProbe();
    record('INS.flow.private-access', denied.storage === 403 && denied.language === 403 && denied.postgres === 'refused' && results.some(item => item.id === 'INS.flow.batch-enrich' && item.ok), denied);
  });

  await guard('INS.lifecycle.compile', async () => {
    const compiled = await target.compile();
    record('INS.lifecycle.compile', compiled.ok, compiled.detail);
  });
  const evidenceIds = ['INS.lifecycle.portal', 'INS.lifecycle.recording'];
  await guard(evidenceIds, async () => {
    const evidence = await target.capturePortal?.();
    for (const id of evidenceIds.filter(want)) {
      const detail = evidence?.[id.split('.').at(-1)];
      if (detail) record(id, true, detail);
      else record(id, false, { reason: 'no portal capture in this run' }, 'external');
    }
  });
  return { results, timings, repairs, batchStats };
}
