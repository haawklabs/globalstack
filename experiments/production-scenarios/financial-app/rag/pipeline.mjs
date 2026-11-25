import { createHash, randomUUID } from 'node:crypto';
import { calculationAgent, grantTools, planQuestion, Refusal, researchAgent, synthesisAgent, validateNumbers } from './agents.mjs';
import { accessFilter, chunkFiling } from './chunking.mjs';

const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
// Fail-closed thresholds for Content Safety severities (0, 2, 4, 6).
export const safetyPolicy = { blockAtSeverity: 2, onOutage: 'fail-closed' };

export class PipelineError extends Error {
  constructor(status, outcome, message) { super(message); Object.assign(this, { status, outcome }); }
}

// Ingestion: chunk, embed and index one stored filing. Replaces every chunk of older revisions
// and of the same document, so stale chunks cannot be cited after an update or delete.
export async function ingestFiling({ bytes, acl, ocrPages, openai, search, trace = () => {} }) {
  const chunks = chunkFiling(bytes, { acl, ocrPages });
  const { vectors, model } = await openai.embed(chunks.map(chunk => chunk.content));
  await search.upload(chunks.map((chunk, i) => ({ '@search.action': 'mergeOrUpload', ...chunk, contentVector: vectors[i] })));
  trace('ingest.indexed', { documentId: chunks[0].documentId, chunks: chunks.length, model, dimensions: vectors[0].length });
  return { documentId: chunks[0].documentId, chunks: chunks.map(chunk => ({ id: chunk.id, chunkSha256: chunk.chunkSha256, page: chunk.page, kind: chunk.kind, extraction: chunk.extraction })),
    model, dimensions: vectors[0].length };
}

// Indexed chunks of one filing within the caller's tenant, for operator verification. Vectors are not returned.
export async function listFilingChunks({ documentId, tenant, search }) {
  const hits = await search.query({ search: '*', filter: `tenantId eq '${tenant}' and documentId eq '${documentId}'`, top: 100,
    select: 'id,tenantId,documentId,revision,page,kind,extraction,acl,sourceSha256,chunkSha256' });
  return hits.value.map(({ '@search.score': _, ...hit }) => hit).sort((a, b) => a.page - b.page);
}

export async function deleteFiling({ documentId, tenant, search, trace = () => {} }) {
  const hits = await search.query({ search: '*', filter: `tenantId eq '${tenant}' and documentId eq '${documentId}'`, select: 'id', top: 100 });
  if (hits.value.length) await search.upload(hits.value.map(hit => ({ '@search.action': 'delete', id: hit.id })));
  trace('ingest.deleted', { documentId, chunks: hits.value.length });
  return hits.value.length;
}

// Answers one question for an authenticated principal. The tenant and groups come from the
// validated token, never from the request body. Nothing is released before its audit is durable.
export function createAnswerPipeline({ openai, safety, search, audit, log = () => {}, now = Date.now }) {
  return async function answer({ question, principal, idempotencyKey, correlationId = randomUUID(), signal, onEvent = () => {} }) {
    const started = now(), steps = [];
    const trace = (event, data = {}) => {
      const entry = { event, correlationId, at: new Date(now()).toISOString(), ...data };
      steps.push({ event, ...(data.agent ? { agent: data.agent } : {}), ...(data.tool ? { tool: data.tool } : {}) });
      log(entry); onEvent(entry);
    };
    const tenant = principal.tenant, groups = principal.groups;
    accessFilter(tenant, groups);
    if (typeof question !== 'string' || !question.trim() || question.length > 2000) throw new PipelineError(400, 'invalid', 'A question of at most 2000 characters is required.');
    const requestId = sha([tenant, principal.subject, idempotencyKey ?? correlationId]).slice(0, 40);
    const replay = await audit.read(requestId, { signal }).catch(error => {
      trace('audit.failed', { message: error.message });
      throw new PipelineError(503, 'audit-unavailable', 'The audit store is unavailable; no answer is released.');
    });
    if (replay) { trace('audit.replayed', { requestId }); return { ...replay.response, requestId, correlationId, replayed: true }; }

    const checkAbort = () => { if (signal?.aborted) throw new PipelineError(499, 'cancelled', 'The request was cancelled before release.'); };
    const guarded = async (service, work) => {
      try { return await work(); } catch (error) {
        if (error instanceof PipelineError || error instanceof Refusal) throw error;
        // Classify by the service that actually failed; research, for example, also calls the embedding model.
        if (error.service) service = error.service;
        trace('dependency.failed', { service, status: error.status ?? 0, code: error.code });
        if (service === 'contentsafety') throw new PipelineError(503, 'safety-unavailable', 'Content Safety is unavailable; the request is refused (fail-closed).');
        if (service === 'openai') throw new PipelineError(503, 'model-unavailable', `The model is unavailable after bounded retries (${error.status ?? 'timeout'}).`);
        if (service === 'search') throw new PipelineError(502, 'retrieval-unavailable', 'Retrieval failed.');
        throw error;
      }
    };
    const onAttempt = attempt => trace('dependency.attempt', attempt);
    let response;
    try {
      const input = await guarded('contentsafety', () => safety.analyze(question, { onAttempt }));
      trace('safety.input', input);
      const flagged = [...Object.entries(input.severities).filter(([, severity]) => severity >= safetyPolicy.blockAtSeverity).map(([category]) => category),
        ...input.blocklistHits.map(() => 'Blocklist')];
      if (flagged.length) throw new Refusal('input-blocked', `The question was blocked by input moderation (${[...new Set(flagged)].join(', ')}).`);
      const userShield = await guarded('contentsafety', () => safety.shield(question, [], { onAttempt }));
      trace('safety.prompt-shield.user', { attackDetected: userShield.user });
      if (userShield.user) throw new Refusal('input-blocked', 'The question was blocked by Prompt Shields.');

      const plan = planQuestion(question);
      trace('agent.planner', { agent: 'planner', plan: { company: plan.company, operation: plan.operation, metric: plan.metric } });
      checkAbort();
      const researchTools = grantTools('research', ['search', 'embed'], { search: request => search.query(request),
        embed: inputs => openai.embed(inputs, { onAttempt }) }, trace);
      const chunks = await guarded('search', () => researchAgent({ search: { query: researchTools.search }, embed: researchTools.embed })({ plan, tenant, groups, question, trace }));
      const documentShield = chunks.length ? await guarded('contentsafety', () => safety.shield(question, chunks.map(hit => hit.content), { onAttempt })) : { documents: [] };
      const trusted = chunks.filter((_, i) => !documentShield.documents[i]);
      const documentAttacks = chunks.filter((_, i) => documentShield.documents[i]).map(hit => hit.id);
      trace('safety.prompt-shield.documents', { checked: chunks.length, attacks: chunks.filter((_, i) => documentShield.documents[i]).map(hit => hit.id) });

      const result = calculationAgent({ plan, chunks: trusted, tenant });
      trace('agent.calculation', { agent: 'calculation', tool: 'calculateFinancialMetric', value: result.value, citations: result.citations });
      checkAbort();
      const synthesisTools = grantTools('synthesis', ['chat'], { chat: (messages, options) => openai.chat(messages, { ...options, onAttempt }) }, trace);
      const draft = await guarded('openai', () => synthesisAgent({ chat: synthesisTools.chat })({ plan, result }));
      const checked = validateNumbers(draft.filtered ? '' : draft.draft, draft.reference, result.value);
      trace('validation.numeric', { status: checked.status, draft: draft.draft.slice(0, 300), unsupported: checked.unsupported, missing: checked.missing });
      const text = `${checked.text} ${draft.citations}`;
      const output = await guarded('contentsafety', () => safety.analyze(text, { onAttempt }));
      trace('safety.output', output);
      if (output.blocklistHits.length || Object.values(output.severities).some(severity => severity >= safetyPolicy.blockAtSeverity)) throw new Refusal('output-blocked', 'The answer was withheld by output moderation.');
      response = { outcome: 'answer', answer: text, value: result.value, unit: result.unit, currency: result.currency,
        citations: result.citations, sources: result.sources, numericValidation: checked.status, documentAttacks };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      trace('answer.refused', { outcome: error.outcome });
      response = { outcome: error.outcome, answer: error.message, citations: [] };
    }
    checkAbort();
    const record = { id: requestId, tenantId: tenant, schemaVersion: 2, correlationId, subjectHash: sha(principal.subject).slice(0, 16),
      questionHash: sha(question), outcome: response.outcome, response, steps, latencyMs: now() - started, createdAt: new Date(started).toISOString() };
    try {
      await audit.create(record, { signal });
    } catch (error) {
      const existing = await audit.read(requestId).catch(() => null);
      if (existing?.questionHash === record.questionHash) { trace('audit.replayed', { requestId }); return { ...existing.response, requestId, correlationId: existing.correlationId, replayed: true }; }
      trace('audit.failed', { message: error.message });
      throw new PipelineError(503, 'audit-unavailable', 'The answer could not be audited and was not released.');
    }
    trace('audit.committed', { requestId });
    return { ...response, requestId, correlationId, latencyMs: record.latencyMs };
  };
}

// Dashboard aggregates come only from the caller's tenant partition.
export async function dashboard({ audit, tenant }) {
  const items = await audit.query('SELECT c.id, c.outcome, c.latencyMs, c.createdAt FROM c WHERE c.tenantId = @tenant ORDER BY c.createdAt DESC',
    [{ name: '@tenant', value: tenant }]);
  const byOutcome = {};
  for (const item of items) byOutcome[item.outcome] = (byOutcome[item.outcome] ?? 0) + 1;
  const latencies = items.map(item => item.latencyMs).sort((a, b) => a - b);
  return { tenant, total: items.length, byOutcome, p50LatencyMs: latencies[Math.floor(latencies.length / 2)] ?? null,
    latest: items.slice(0, 10).map(item => ({ id: item.id, outcome: item.outcome, createdAt: item.createdAt })) };
}
