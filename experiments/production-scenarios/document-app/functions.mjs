import { app } from '@azure/functions';
import df from 'durable-functions';
import { documentEvent } from './events.mjs';
import { applicationConfig, clients, drainOutbox, recordFailure, scanAndStore, settleFailures } from './adapters.mjs';
import { processingContext } from './repository.mjs';
import { createScannerDiagnostic } from './scanner-diagnostic.mjs';
import { createUploadDiagnostic } from './upload-diagnostic.mjs';
import { createEventDiagnostic } from './event-diagnostic.mjs';
import { createPublicationDiagnostic } from './publication-diagnostic.mjs';
import { createDatabaseDiagnostic } from './database-diagnostic.mjs';
import { createKeyVaultDiagnostic } from './key-vault-diagnostic.mjs';
import { createEventReceipts } from './event-receipts.mjs';
import { existingOrchestrationStatus } from './durable-status.mjs';

if (process.env.SCANNER_DIAGNOSTIC_ENABLED === 'true') {
  app.http('scannerDiagnostic', { route: 'scanner-diagnostic', methods: ['POST'], authLevel: 'admin', handler: createScannerDiagnostic() });
}
if (process.env.DOCUMENT_UPLOAD_DIAGNOSTIC_ENABLED === 'true') {
  app.http('uploadDiagnostic', { route: 'upload-diagnostic', methods: ['POST'], authLevel: 'admin', handler: createUploadDiagnostic() });
}
let eventReceipts;
if (process.env.DOCUMENT_EVENT_DIAGNOSTIC_ENABLED === 'true') {
  eventReceipts = createEventReceipts();
  app.http('publicationDiagnostic', { route: 'publication-diagnostic', methods: ['GET'], authLevel: 'admin',
    handler: createPublicationDiagnostic() });
  const diagnostic = createEventDiagnostic();
  app.eventGrid('documentEventDiagnostic', { handler: diagnostic.onEvent });
  app.http('documentEventDiagnosticStatus', { route: 'event-diagnostic-status', methods: ['POST'], authLevel: 'admin', handler: diagnostic.status });
}
if (process.env.DOCUMENT_DATABASE_DIAGNOSTIC_ENABLED === 'true') {
  app.http('databaseDiagnostic', { route: 'database-diagnostic', methods: ['GET'], authLevel: 'admin',
    handler: createDatabaseDiagnostic() });
}

if (process.env.DOCUMENT_KEY_VAULT_DIAGNOSTIC_ENABLED === 'true') {
  app.http('keyVaultDiagnostic', { route: 'key-vault-diagnostic/{probe}', methods: ['GET'], authLevel: 'admin',
    handler: createKeyVaultDiagnostic() });
}

app.http('workerHealth', { route: 'health', methods: ['GET'], authLevel: 'anonymous',
  handler: () => ({ jsonBody: { worker: 'ready' } }),
});

app.eventGrid('documentUploaded', {
  extraInputs: [df.input.durableClient()],
  handler: async (event, context) => {
    const parsed = documentEvent(event, applicationConfig());
    if (!parsed) { context.log(JSON.stringify({ stage: 'event_ignored' })); return; }
    if (eventReceipts) await eventReceipts.received(event, parsed, context);
    const { pool } = await clients();
    const input = await processingContext(pool, parsed);
    const client = df.getClient(context);
    const existing = await existingOrchestrationStatus(client, input.correlationId);
    if (existing) {
      if (eventReceipts) await eventReceipts.duplicate(event, input, existing, context);
      context.log(JSON.stringify({ stage: 'event_duplicate', correlationId: input.rootCorrelationId, processingId: input.correlationId, runtimeStatus: existing.runtimeStatus }));
      return;
    }
    await client.startNew('documentWorkflow', { instanceId: input.correlationId, input });
    context.log(JSON.stringify({ stage: 'orchestration_started', correlationId: input.rootCorrelationId, processingId: input.correlationId }));
  },
});

df.app.orchestration('documentWorkflow', function* (context) {
  const input = context.df.getInput();
  const retry = new df.RetryOptions(2000, 3);
  try {
    const result = yield context.df.callActivityWithRetry('scanAndStore', retry, input);
    yield context.df.callActivityWithRetry('deliverIndexChanges', retry, null);
    return result;
  } catch (error) {
    yield context.df.callActivityWithRetry('recordProcessingFailure', retry, input);
    throw error;
  }
});

df.app.activity('scanAndStore', { handler: scanAndStore });
df.app.activity('deliverIndexChanges', { handler: (_input, context) => drainOutbox(context) });
df.app.activity('recordProcessingFailure', { handler: recordFailure });
app.timer('retryIndexChanges', { schedule: '*/15 * * * * *', handler: (_timer, context) => drainOutbox(context) });
app.timer('settleDocumentFailures', { schedule: '*/15 * * * * *', handler: (_timer, context) => settleFailures(context) });
