import { blobEvent, correlationFor, readTranscript, TranscriptError } from './events.mjs';
import { ServiceError } from './http.mjs';
import { ClassificationError, estimateTokens, payloadSha256 } from './classification.mjs';
import { manifestEntry, PiiUnavailableError, redactTranscript } from './pii.mjs';
import { reserveTokens, settleTokens } from './ledger.mjs';
import { beginItem, contentTwin, deferItem, deleteTranscript, dueDeferred, existingTranscript, markDedupe, recordFailure, recordManifest,
  saveTranscript, vectorLiteral } from './repository.mjs';
import { genAiAttributes, inSpan } from './telemetry.mjs';

export function createLimiter(max) {
  let active = 0; const waiting = [];
  const release = () => { active--; waiting.shift()?.(); };
  return async work => {
    while (active >= max) await new Promise(done => waiting.push(done));
    active++;
    try { return await work(); } finally { release(); }
  };
}

export class Deferred extends Error {
  constructor(code, resumeAt) { super(code); Object.assign(this, { code, resumeAt }); }
}

// Maps a processing failure onto a registered outcome: defer (resume later, no attempt used),
// park (permanent until repaired), retry within bounds, or rethrow when state cannot be recorded.
export function classifyFailure(error, { now = new Date(), modelBackoffMs = 60000 } = {}) {
  if (error instanceof Deferred) return { kind: 'defer', code: error.code, resumeAt: error.resumeAt };
  if (error.code === '42703' || error.code === '42P01') return { kind: 'park', code: 'schema-drift' };
  if (error instanceof TranscriptError) return { kind: 'retry', code: error.code };
  if (error instanceof PiiUnavailableError || error.service === 'language') return { kind: 'retry', code: 'pii-unavailable' };
  if (error instanceof ClassificationError) return { kind: 'retry', code: 'classification-invalid' };
  if (error.service === 'storage') return { kind: 'retry', code: [401, 403].includes(error.status) ? 'storage-forbidden' : 'storage-unavailable' };
  if (error.service === 'openai') {
    const transient = error.timeout || error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500 || error.code === 'Timeout';
    return transient ? { kind: 'defer', code: 'model-unavailable', resumeAt: new Date(now.getTime() + modelBackoffMs) } : { kind: 'retry', code: 'model-rejected' };
  }
  if (/^[0-9A-Z]{5}$/.test(error.code ?? '')) return { kind: 'retry', code: 'database-error' };
  return { kind: 'throw', code: 'database-unavailable' };
}

export function createProcessor({ pool, blobs, language, model, config, tracer, log = () => {}, now = () => new Date() }) {
  const limit = createLimiter(config.maxConcurrent);

  async function enrich({ transcriptId, blobName, etag, correlationId }, span) {
    const blob = await blobs.read(config.container, blobName);
    if (!blob) return { outcome: 'missing' };
    if (etag && blob.etag && blob.etag !== etag) return { outcome: 'superseded' };
    const transcript = readTranscript(blob, transcriptId);
    span.setAttribute('insights.region', transcript.region);
    const existing = await existingTranscript(pool, transcriptId);
    if (existing?.content_sha256 === transcript.contentSha256) {
      await markDedupe(pool, { transcriptId, contentSha256: transcript.contentSha256 });
      return { outcome: 'dedupe' };
    }
    const base = { transcriptId, blobName, contentSha256: transcript.contentSha256, textSha256: transcript.textSha256, region: transcript.region, product: transcript.product,
      agent: transcript.agent, callDate: transcript.callDate, correlationId };
    const twin = await contentTwin(pool, transcript.textSha256, transcriptId);
    if (twin) {
      await saveTranscript(pool, { ...base, sentiment: twin.sentiment, topic: twin.topic, churnRisk: twin.churn_risk, summary: twin.summary,
        redactedText: twin.redacted_text, duplicateOf: twin.transcript_id, model: twin.model, modelApi: twin.model_api,
        embedding: twin.embedding, embeddingModel: twin.embedding_model, dimensions: twin.dimensions });
      return { outcome: 'duplicate', duplicateOf: twin.transcript_id };
    }
    // Nothing reaches the model unless Language redaction succeeded.
    const redaction = await inSpan(tracer, 'language pii', { 'insights.correlation_id': correlationId }, () => redactTranscript(transcript.text, { language }));
    const classifyPayload = model.payload(redaction.redactedText);
    const embedPayload = model.embeddingPayload(redaction.redactedText);
    const estimate = estimateTokens(redaction.redactedText) + classifyPayload.max_output_tokens + Math.ceil(redaction.redactedText.length / 3) + 10;
    const reservation = await reserveTokens(pool, { now: now(), windowSeconds: config.budgetWindowSeconds, budget: config.tokenBudget, estimate });
    if (!reservation.granted) throw new Deferred('budget-exhausted', reservation.resumeAt);
    let used = 0;
    try {
      for (const [purpose, payload] of [['classify', classifyPayload], ['embed', embedPayload]]) {
        await recordManifest(pool, manifestEntry({ transcriptId, contentSha256: transcript.contentSha256, purpose, payload,
          entityCounts: redaction.entityCounts, backstopHits: redaction.backstopHits, correlationId }));
      }
      const classified = await inSpan(tracer, `chat ${config.chatDeployment}`, genAiAttributes({ operation: 'chat', model: config.chatDeployment, correlationId }), async child => {
        const result = await model.classify(classifyPayload);
        child.setAttributes(genAiAttributes({ operation: 'chat', model: config.chatDeployment, correlationId, usage: result.usage }));
        return result;
      });
      used += classified.usage.total;
      const embedded = await inSpan(tracer, `embeddings ${config.embeddingDeployment}`, genAiAttributes({ operation: 'embeddings', model: config.embeddingDeployment, correlationId }),
        () => model.embed(embedPayload));
      used += embedded.usage.total;
      await saveTranscript(pool, { ...base, ...classified.classification, redactedText: redaction.redactedText, model: classified.model ?? config.chatDeployment,
        modelApi: classified.api, embedding: vectorLiteral(embedded.vector), embeddingModel: embedded.model ?? config.embeddingDeployment, dimensions: embedded.vector.length });
      return { outcome: 'enriched', tokens: used, api: classified.api, entities: Object.values(redaction.entityCounts).reduce((a, b) => a + b, 0) };
    } finally {
      await settleTokens(pool, { window: reservation.window, reserved: reservation.reserved, actual: used || undefined }).catch(() => {});
    }
  }

  async function processItem(item, source) {
    return limit(() => inSpan(tracer, 'insights.process', { 'insights.correlation_id': item.correlationId, 'insights.transcript_id': item.transcriptId,
      'insights.source': source }, async span => {
      const state = await beginItem(pool, item);
      if (state.status === 'done') {
        await markDedupe(pool, { transcriptId: item.transcriptId, contentSha256: null }).catch(() => {});
        span.setAttribute('insights.outcome', 'dedupe');
        return { outcome: 'dedupe' };
      }
      try {
        const result = await enrich(item, span);
        span.setAttribute('insights.outcome', result.outcome);
        log({ event: 'transcript.processed', correlationId: item.correlationId, transcriptId: item.transcriptId, source, ...result });
        return result;
      } catch (error) {
        const failure = classifyFailure(error, { now: now(), modelBackoffMs: config.modelBackoffMs });
        span.setAttribute('insights.outcome', failure.code);
        log({ event: 'transcript.failed', correlationId: item.correlationId, transcriptId: item.transcriptId, source, kind: failure.kind, code: failure.code,
          status: error.status ?? null, sqlState: /^[0-9A-Z]{5}$/.test(error.code ?? '') ? error.code : null });
        if (failure.kind === 'throw') throw error;
        if (failure.kind === 'defer') { await deferItem(pool, { transcriptId: item.transcriptId, code: failure.code, resumeAt: failure.resumeAt }); return { outcome: 'deferred', code: failure.code }; }
        const recorded = await recordFailure(pool, { transcriptId: item.transcriptId, code: failure.code, message: error.message,
          permanent: failure.kind === 'park', maxAttempts: config.maxAttempts });
        if (recorded.status === 'deadlettered') {
          await blobs.write(config.itemDeadLetterContainer, `${item.transcriptId}.json`, { transcriptId: item.transcriptId, blobName: item.blobName,
            etag: item.etag, errorCode: failure.code, attempts: recorded.attempts, correlationId: item.correlationId, at: now().toISOString() })
            .catch(write => log({ event: 'deadletter.write-failed', correlationId: item.correlationId, status: write.status ?? null }));
        }
        return { outcome: recorded.status, code: failure.code, attempts: recorded.attempts, retry: recorded.status === 'failed' };
      }
    }));
  }

  return {
    // Event Grid path. A retryable failure is rethrown so Event Grid redelivers within its policy.
    async handleEvent(event) {
      const parsed = blobEvent(event, { storageAccount: config.storageAccount, container: config.container });
      if (!parsed) return { outcome: 'ignored' };
      if (parsed.deleted) {
        return inSpan(tracer, 'insights.retention', { 'insights.correlation_id': parsed.correlationId, 'insights.transcript_id': parsed.transcriptId }, async () => {
          const removed = await deleteTranscript(pool, parsed.transcriptId);
          log({ event: 'transcript.deleted', correlationId: parsed.correlationId, transcriptId: parsed.transcriptId, removed });
          return { outcome: 'deleted', removed };
        });
      }
      const result = await processItem(parsed, 'event');
      if (result.retry) throw Object.assign(new Error(`retryable ${result.code}`), { code: result.code });
      return result;
    },
    // Timer path: deferred items whose window has opened, in order, a few at a time.
    async resumeDeferred() {
      const due = await dueDeferred(pool, config.resumeBatch);
      const outcomes = [];
      for (const row of due) {
        const item = { transcriptId: row.transcript_id, blobName: row.blob_name, etag: row.etag, correlationId: correlationFor(row.transcript_id, row.etag) };
        const result = await processItem(item, 'resume');
        if (result.retry) await deferItem(pool, { transcriptId: item.transcriptId, code: result.code, resumeAt: new Date(now().getTime() + config.modelBackoffMs) });
        outcomes.push({ transcriptId: item.transcriptId, ...result });
        if (result.code === 'budget-exhausted') break;
      }
      return outcomes;
    },
    payloadSha256,
  };
}

export { ServiceError };
