import { app } from '@azure/functions';
import { createBlobClient, createLanguageClient, createModelClient } from './lib/clients.mjs';
import { createProcessor } from './lib/processor.mjs';
import { credential, databasePool, endpoint, env, numberSetting } from './lib/runtime.mjs';
import { startTelemetry } from './lib/telemetry.mjs';

const settings = () => ({
  storageAccount: env('STORAGE_ACCOUNT'), container: env('LANDING_CONTAINER'), itemDeadLetterContainer: env('ITEM_DEADLETTER_CONTAINER'),
  chatDeployment: env('OPENAI_CHAT_DEPLOYMENT'), embeddingDeployment: env('OPENAI_EMBEDDING_DEPLOYMENT'),
  maxConcurrent: numberSetting('PROCESSOR_MAX_CONCURRENT', 2), maxAttempts: numberSetting('ITEM_MAX_ATTEMPTS', 3),
  tokenBudget: numberSetting('TOKEN_BUDGET_PER_WINDOW', 200000), budgetWindowSeconds: numberSetting('TOKEN_BUDGET_WINDOW_SECONDS', 600),
  modelTimeoutMs: numberSetting('MODEL_TIMEOUT_MS', 60000), modelBackoffMs: numberSetting('MODEL_BACKOFF_MS', 60000), resumeBatch: numberSetting('RESUME_BATCH', 4),
  maxOutputTokens: numberSetting('MODEL_MAX_TOKENS', 200), revision: process.env.APP_REVISION ?? 'unknown',
});

let started;
const processor = () => started ??= (async () => {
  const config = settings(), identity = credential();
  const tracer = await startTelemetry({ serviceName: 'insights-processor', clientId: process.env.AZURE_CLIENT_ID });
  const cognitive = 'https://cognitiveservices.azure.com/.default';
  return createProcessor({ config, tracer, log: entry => console.log(JSON.stringify(entry)),
    pool: await databasePool(identity, { max: config.maxConcurrent + 2 }),
    blobs: createBlobClient({ endpoint: endpoint(identity, 'BLOB', 'https://storage.azure.com/.default', 20000) }),
    language: createLanguageClient({ endpoint: endpoint(identity, 'LANGUAGE', cognitive, 20000) }),
    model: createModelClient({ endpoint: endpoint(identity, 'OPENAI', cognitive, config.modelTimeoutMs), chatDeployment: config.chatDeployment,
      embeddingDeployment: config.embeddingDeployment, maxOutputTokens: config.maxOutputTokens,
      retry: { attempts: numberSetting('MODEL_RETRY_ATTEMPTS', 3), baseDelayMs: 2000, maxDelayMs: 20000 } }) });
})().catch(error => { started = undefined; throw error; });

app.http('health', { route: 'health', methods: ['GET'], authLevel: 'anonymous', handler: () => {
  const { revision, maxConcurrent, maxAttempts, tokenBudget, budgetWindowSeconds, modelTimeoutMs, chatDeployment, embeddingDeployment } = settings();
  return { jsonBody: { status: 'ok', revision, maxConcurrent, maxAttempts, tokenBudget, budgetWindowSeconds, modelTimeoutMs, chatDeployment, embeddingDeployment } };
} });

app.eventGrid('transcriptEvents', { handler: async (event, context) => {
  const result = await (await processor()).handleEvent(event);
  context.log(JSON.stringify({ event: 'event.handled', eventId: event.id, outcome: result.outcome }));
} });

app.timer('resumeDeferred', { schedule: '*/30 * * * * *', handler: async (_timer, context) => {
  const outcomes = await (await processor()).resumeDeferred();
  if (outcomes.length) context.log(JSON.stringify({ event: 'deferred.resumed', outcomes: outcomes.map(item => [item.transcriptId, item.outcome, item.code ?? null]) }));
} });
