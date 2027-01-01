import { fileURLToPath } from 'node:url';
import { verifyDocumentNetworkDenial, documentWorkerFirewallControls } from './document-network-denial.mjs';
import { retainPrivateRunFailure } from './private-run-failure.mjs';
import { verifyDocumentLatency } from './document-latency-flow.mjs';
import { loadDocumentLatencyFixtures } from './document-latency-fixtures.mjs';
import { verifyDocumentKeyVaultProbe } from './document-key-vault-probe.mjs';
import { readDocumentEventGridDeadLetter } from './document-eventgrid-deadletter.mjs';
import { verifyNativeDocumentFailureQueue } from './document-native-failure-queue.mjs';
import { verifyDocumentDeadLetterReplay } from './document-dead-letter-replay.mjs';
import { createDocumentDurableRestarter } from './document-durable-restart.mjs';
import { verifyDurableInstanceResponse } from './document-durable-response.mjs';
import { verifyDocumentTransientRetry } from './document-transient-retry.mjs';
import { verifyDocumentAuthorizationIsolation } from './document-authorization-isolation.mjs';
import { createDocumentAuthorizationObserver } from './document-authorization-observer.mjs';
import { verifyDocumentInflightOrdering } from './document-inflight-ordering.mjs';
import { createDocumentOrderingObserver } from './document-ordering-observer.mjs';
import { createPilotTokenProvider } from './pilot-token-provider.mjs';
import { verifyDocumentApplicationRollback } from './document-application-rollback.mjs';
import { observeNativeWorkerImage, verifyNativeWorkerRetired, verifyRollbackImageAncestry } from './document-native-image-observation.mjs';
import { verifyNativeDocumentLogTrace } from './document-native-log-trace.mjs';
import { verifyDocumentBrokenRole } from './document-broken-role.mjs';
import { signalNativeScannerEngine } from './document-scanner-engine-control.mjs';
import { verifyDocumentScannerUnavailable } from './document-scanner-unavailable.mjs';
import { verifyDocumentEventFilterDrift } from './document-event-filter-drift.mjs';
import { verifyDocumentRepeatApply } from './document-repeat-apply.mjs';
import { verifyDocumentBrokenDatabase } from './document-broken-database.mjs';
import { readDocumentWorkerEventReceipt } from './document-worker-event-receipt.mjs';
import { verifyDocumentBrokenFilter } from './document-broken-filter.mjs';
import { verifyDocumentBlobIndexer } from './document-blob-indexer-probe.mjs';
import { documentAtomicityFault, readDocumentAtomicityState } from './document-atomicity-fault.mjs';
import { verifyDocumentAtomicity } from './document-atomicity-probe.mjs';
import { documentIdentity } from './document-app/repository.mjs';
import { loadDocumentFailureFixtures, verifyDocumentFailureInputs } from './document-failure-inputs.mjs';
import { documentRunStage, safeRunFailure } from './run-failure.mjs';
import { checkDocumentPrerequisites, describeDocumentFailure, documentMinFreeGiB } from './document-preflight.mjs';
import { verifyDocumentRawSearch } from './document-raw-search.mjs';
import { verifyDocumentUploadLimits } from './document-upload-limits.mjs';
import { verifyDocumentUploadAuthentication } from './document-upload-auth.mjs';
import { loadDocumentFormatFixtures, verifyDocumentFormatFlow } from './document-format-flow.mjs';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFile, mkdir, writeFile, statfs } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { createDocumentNativeEnvironment } from './document-native-environment.mjs';
import { documentDeploymentPlan } from './document-deployment-plan.mjs';
import { createDocumentDeploymentAdapter } from './document-deployment-adapter.mjs';
import { verifyDocumentPublicDetection } from './document-public-detection.mjs';
import { verifyDocumentPublicFlow } from './document-public-flow.mjs';
import { cleanupCombinedDocument, combinedDocumentScope } from './document-combined-cleanup.mjs';
import { createHash } from 'node:crypto';
import { verifyDocumentConcurrentFlow } from './document-concurrent-flow.mjs';
import { documentWorkerDatabaseSettings, documentWorkerSettings } from './document-worker-settings.mjs';
import { verifyDocumentPublicationRecovery } from './document-publication-recovery.mjs';
import { verifyDocumentFilterDenial } from './document-filter-denial.mjs';
import { startPortalRecording } from './portal-recording.mjs';

if (process.env.LOCAL_DOCUMENT_AUTHORIZATION_ISOLATION === 'true') assert.equal(process.env.LOCAL_DOCUMENT_CONCURRENCY, 'true', 'Authorization fixtures require retained concurrent sources');
if (process.env.LOCAL_DOCUMENT_DLQ_REPLAY === 'true') assert.equal(process.env.LOCAL_DOCUMENT_SCANNER_OUTAGE, 'true', 'Replay requires a real scanner outage and repair');
if (process.env.LOCAL_DOCUMENT_TRANSIENT_RETRY === 'true') assert.equal(process.env.LOCAL_DOCUMENT_SCANNER_OUTAGE, 'true', 'Retry qualification requires scanner control');

if (process.env.LOCAL_DOCUMENT_EVENTGRID_DEADLETTER === 'true') assert.equal(process.env.LOCAL_DOCUMENT_DISABLED_TRIGGER_PROBE, 'true');

if (process.env.LOCAL_DOCUMENT_TRACE === 'true') assert.equal(process.env.LOCAL_DOCUMENT_CAPTURE_LOGS, 'true', 'Trace requires actual runtime streams');

if (process.env.LOCAL_DOCUMENT_RESTART_REPLAY === 'true') {
  assert.equal(process.env.LOCAL_PUBLICATION_RECOVERY, 'true', 'Restart replay requires the worker-replacement probe');
  assert.equal(process.env.LOCAL_DOCUMENT_CONCURRENCY, 'true', 'Restart replay requires retained document evidence');
}

const latencyCorpus = process.env.LOCAL_DOCUMENT_LATENCY === 'true' ? await loadDocumentLatencyFixtures() : undefined;
const ids = count => Array.from({ length: count }, randomUUID);
const roleRequiredAttempt = process.env.LOCAL_DOCUMENT_ROLE_REQUIRED_ATTEMPT;
assert.ok(roleRequiredAttempt === undefined || /^[0-2]$/.test(roleRequiredAttempt), 'Required native role attempt must be 0, 1 or 2');
const manifest = { subscription: '00000000-0000-0000-0000-000000000000', publisher: randomUUID(),
  group: 'gs-conformance-pilot', runId: randomBytes(6).toString('hex'), roles: ids(7),
  documentRoles: ids(3), searchRoles: ids(5), ingressRoles: ids(2), failureRoles: ids(2), ...(process.env.LOCAL_DOCUMENT_KEY_VAULT === 'true' ? { keyVaultRead: true, keyVaultReadRole: randomUUID() } : {}), operatorSearchDataMutation: process.env.LOCAL_DOCUMENT_AUTHORIZATION_ISOLATION === 'true', controlledEgress: true };
const config = { tenantId: process.env.GLOBALSTACK_AZURE_TENANT_ID ?? process.env.ARM_TENANT_ID
  ?? '00000000-0000-0000-0000-000000000000', scannerAudience: randomUUID(), apiAudience: randomUUID(),
  allowedClientId: randomUUID(), allowedPrincipalId: randomUUID(), location: 'westus2', administratorName: 'pilot' };
const directory = resolve(process.env.LOCAL_COMBINED_RUN_DIR ?? `reports/production-scenarios/combined-native-${manifest.runId}`);
await mkdir(directory, { recursive: true, mode: 0o700 });
const images = new Map();
const evidence = {
  scope: 'Local combined deployment and native readiness only. Local image config hashes are mapping identifiers, not registry manifest digests. Includes SQL and Search setup plus a public API clean-document lifecycle using a signed local test identity. Includes harmless detection-signature API probes. No Azure parity, real Entra sign-in, independent scanner artifact verification, failure-queue or full-scenario claim.',
  startedAt: new Date().toISOString(), stages: [], cleanup: false, nativeCleanup: false,
};
const queueTiming = [];
let queueTimingOverflow = false;
let environment, setupStage = 'native-initialization', recording = null, recordedData = null;
try {
  await checkDocumentPrerequisites({ enter: stage => { setupStage = stage; } });
  setupStage = 'preflight-disk';
  const disk = await statfs(directory);
  const floor = documentMinFreeGiB(process.env);
  assert.ok(disk.bavail * disk.bsize >= floor * 1024 ** 3, `At least ${floor} GiB free space is required`);
  const references = {}, pendingImages = [];
  setupStage = 'image-inspection';
  for (const [kind, tag] of Object.entries({ worker: process.env.LOCAL_COMBINED_WORKER_IMAGE ?? 'ghcr.io/haawklabs/globalstack/document-functions:local',
    scanner: process.env.LOCAL_SCANNER_IMAGE ?? 'ghcr.io/haawklabs/globalstack/document-scanner:regression', ingress: 'ghcr.io/haawklabs/globalstack/document-ingress:local',
    ...(process.env.LOCAL_DOCUMENT_ROLLBACK === 'true' ? { 'worker-bad': 'ghcr.io/haawklabs/globalstack/document-functions:rollback-bad-v1' } : {}) })) {
    const id = execFileSync('docker', ['image', 'inspect', tag, '--format', '{{.Id}}'], { encoding: 'utf8' }).trim();
    references[kind] = `gs${manifest.runId}images.azurecr.io/${kind}@${id}`;
    pendingImages.push([references[kind], id]);
  }
  setupStage = 'run-metadata';
  Object.assign(evidence, {
    revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    sourceDirty: Boolean(execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()),
    imageSources: Object.fromEntries(Object.entries(references).map(([kind, reference]) => [kind, pendingImages.find(([key]) => key === reference)[1]])),
  });
  setupStage = 'signing-keys';
  const publisherKeys = await generateKeyPair('RS256');
  const publisherIssuer = 'https://publisher.local.example/';
  const publisherTrust = { issuer: publisherIssuer, tenantId: config.tenantId, subscriptionIds: [manifest.subscription],
    jwks: { keys: [{ ...await exportJWK(publisherKeys.publicKey), kid: 'local-publisher', alg: 'RS256', use: 'sig' }] } };
  const ingressKeys = await generateKeyPair('RS256');
  const ingressIssuer = `https://login.microsoftonline.com/${config.tenantId}/v2.0`;
  const ingressTrust = { issuer: ingressIssuer, configurationIssuer: ingressIssuer, tenantId: config.tenantId,
    subscriptionIds: [manifest.subscription],
    jwks: { keys: [{ ...await exportJWK(ingressKeys.publicKey), kid: 'local-ingress', alg: 'RS256', use: 'sig' }] } };
  setupStage = 'native-initialization';
  environment = await createDocumentNativeEnvironment({ manifest, config, directory, images, publisherTrust, ingressTrust,
    captureRuntimeLogs: process.env.LOCAL_DOCUMENT_CAPTURE_LOGS === 'true',
    enableDurableServiceBus: process.env.LOCAL_DOCUMENT_FAILURE_QUEUE === 'true' || process.env.LOCAL_DOCUMENT_DLQ_REPLAY === 'true',
    observeQueueTiming: process.env.LOCAL_DOCUMENT_QUEUE_TIMING === 'true' ? event => {
      if (queueTiming.length < 100000) queueTiming.push(event); else queueTimingOverflow = true;
    } : undefined,
    observe: event => { if (event.surface === 'native-setup') setupStage = event.stage; } });
  // PORTAL_RECORD_DIR records the GlobalStack portal through created, live flow, updated and deleted states.
  if (process.env.PORTAL_RECORD_DIR) recording = await startPortalRecording({ url: environment.portalUrl, dir: resolve(process.env.PORTAL_RECORD_DIR) });
  setupStage = 'deployment';
  for (const [reference, id] of pendingImages) images.set(reference, id);
  const deploy = createDocumentDeploymentAdapter({ manifest, requests: { globalstack: environment.request } });
  const results = {};
  for (const step of documentDeploymentPlan(manifest, config)) {
    setupStage = documentRunStage('deployment', step.stage);
    const template = JSON.parse(await readFile(new URL(`./document-infra/compiled/${step.file}.json`, import.meta.url)));
    const result = await deploy({ target: 'globalstack', step,
      body: { properties: { mode: 'Incremental', template, parameters: step.parameters(results, references) } } });
    const stage = { stage: step.stage, succeeded: result.succeeded, status: result.status,
      state: result.state, error: result.body?.error };
    evidence.stages.push(stage); console.log(JSON.stringify(stage));
    assert.equal(result.succeeded, true, `${step.stage} deployment failed`);
    results[step.stage] = result.outputs;
    if (step.stage === 'database') await environment.bootstrapDatabase(result.outputs);
    if (step.stage === 'search') {
      const now = Math.floor(Date.now() / 1000);
      const token = await new SignJWT({ iss: publisherIssuer, aud: 'https://search.azure.com/',
        tid: config.tenantId, oid: manifest.publisher, iat: now, nbf: now - 1, exp: now + 300 })
        .setProtectedHeader({ alg: 'RS256', kid: 'local-publisher' }).sign(publisherKeys.privateKey);
      evidence.searchProvision = await environment.provisionSearch({ endpoint: results.search.searchEndpoint.value,
        storageResourceId: results.data.accountId.value, token });
    }
    setupStage = documentRunStage('native-settlement', step.stage);
    await environment.settle();
  }
  setupStage = 'workload-network';
  evidence.workloadNetwork = await environment.configureWorkloadNetwork();
  setupStage = 'open-ingress';
  const ingress = await environment.openIngress();
  recordedData = results.data?.accountId?.value ?? null;
  await recording?.mark('created');
  const storageToken = createPilotTokenProvider({ claims: { iss: publisherIssuer, aud: 'https://storage.azure.com/',
    tid: config.tenantId, oid: manifest.publisher }, privateKey: publisherKeys.privateKey, kid: 'local-publisher' });
  setupStage = 'upload-authentication';
  evidence.uploadAuthentication = await verifyDocumentUploadAuthentication({ request: ingress,
    readLandingInventory: () => environment.readLandingInventory({ getToken: storageToken, deadline: Date.now() + 30000 }) });
  const token = createPilotTokenProvider({ claims: { iss: ingressIssuer, aud: config.apiAudience, tid: config.tenantId,
    oid: config.allowedPrincipalId, azp: config.allowedClientId, idtyp: 'app', ver: '2.0',
    roles: ['Documents.Upload', 'Documents.Read', 'Documents.Delete'] }, privateKey: ingressKeys.privateKey, kid: 'local-ingress' });
  const request = async (path, options) => ingress(path,
    { ...options, headers: { ...options.headers, authorization: `Bearer ${await token()}` } });
  setupStage = 'upload-limits';
  evidence.uploadLimits = await verifyDocumentUploadLimits({ request });
  const directSearchToken = createPilotTokenProvider({ claims: { iss: publisherIssuer, aud: 'https://search.azure.com/',
    tid: config.tenantId, oid: manifest.publisher }, privateKey: publisherKeys.privateKey, kid: 'local-publisher' });
  setupStage = 'public-document-lifecycle';
  const baselineStartedAt = new Date().toISOString();
  evidence.publicFlow = await verifyDocumentPublicFlow({ request,
    correlateRequests: process.env.LOCAL_DOCUMENT_TRACE === 'true',
    replayStaleEvent: process.env.LOCAL_DOCUMENT_STALE_EVENT === 'true',
    readCleanEvidence: probe => environment.readEngineEvidence(probe),
    readDurableEvidence: probe => environment.readDurableEvidence(probe, probe.deadline),
    readDuplicateEvidence: async probe => environment.readDuplicateEvidence(probe, probe.deadline, storageToken, await directSearchToken()),
    readRawSearch: probe => verifyDocumentRawSearch({ ...probe, tenantId: config.tenantId,
      request: async (_path, options) => environment.readSearch({ token: await directSearchToken(), body: options.body, timeoutMs: options.timeoutMs }) }) });
  if (latencyCorpus) {
    setupStage = 'document-latency';
    const deadline = Date.now() + 30 * 60000;
    evidence.latency = await verifyDocumentLatency({ fixtures: latencyCorpus.fixtures, runId: manifest.runId, request,
      storageEndpoint: results.data.blobEndpoint.value, tenantId: config.tenantId, principalId: config.allowedPrincipalId,
      deadline, startupEvidence: { deploymentStartedAt: evidence.startedAt, baselineStartedAt,
        baselineCompletedAt: new Date().toISOString(), coldStartIsolation: 'Not established; initial readiness and baseline precede the warm workload.' },
      readEventReceipt: source => readDocumentWorkerEventReceipt({ source, deadline: source.deadline, requirePublishedTime: true,
        storageEndpoint: results.data.blobEndpoint.value, storageResourceId: results.data.accountId.value, tenantId: config.tenantId,
        request: async (path, options) => environment.readDiagnosticBlob(path, { ...options, token: await storageToken() }) }),
      readCleanEvidence: probe => environment.readEngineEvidence(probe, probe.deadline),
      readRawSearch: probe => verifyDocumentRawSearch({ ...probe, tenantId: config.tenantId,
        request: async (_path, options) => environment.readSearch({ token: await directSearchToken(), body: options.body, timeoutMs: options.timeoutMs }) }),
      retainFailure: (error, context) => retainPrivateRunFailure(directory, error, `latency-${context.phase}`, 'globalstack'),
    });
    evidence.latency.fixtureManifestSha256 = latencyCorpus.manifestSha256;
    evidence.latency.generatorImageConfigId = latencyCorpus.generatorImageConfigId;
    assert.equal(evidence.latency.succeeded, true, 'Registered latency targets were not met');
  }
  if (manifest.keyVaultRead) {
    setupStage = 'document-key-vault';
    const scope = combinedDocumentScope(manifest), deadline = Date.now() + 120000, restorationDeadline = deadline + 60000;
    const identity = await environment.request('GET', `${scope.w.identity}?api-version=2023-01-31`);
    assert.equal(identity.status, 200);
    evidence.keyVaultObservations = [];
    evidence.keyVault = await verifyDocumentKeyVaultProbe({ runId: manifest.runId, scope: scope.keyVault, deadline, restorationDeadline,
      expectedAssignment: { id: scope.keyVault.role, scope: scope.keyVault.allowedSecret, principalId: identity.body.properties.principalId,
        roleDefinitionId: `/subscriptions/${manifest.subscription}/providers/Microsoft.Authorization/roleDefinitions/4633458b-17de-408a-b874-0445c86b69e6`,
        description: `globalstack-production-scenarios:${manifest.runId}` },
      requestResource: ({ method, id, body, deadline: limit }) => environment.request(method,
        `${id}?api-version=${id === scope.keyVault.role ? '2022-04-01' : '2023-07-01'}`, body,
        { timeoutMs: Math.min(30000, limit - Date.now()) }),
      readWorker: ({ probe, expectedValue, deadline }) => environment.readWorkerDiagnostic({ deadline,
        route: `key-vault-diagnostic/${probe}`, expectedSecretHash: createHash('sha256').update(expectedValue).digest('hex') }),
      observe: event => evidence.keyVaultObservations.push(event),
    });
  }
  if (process.env.LOCAL_DOCUMENT_DISABLED_TRIGGER_PROBE === 'true') {
    setupStage = 'disabled-eventgrid-trigger-qualification';
    const step = documentDeploymentPlan(manifest, config).find(item => item.stage === 'workerApp');
    const original = step.parameters(results, references);
    const template = JSON.parse(await readFile(new URL('./document-infra/compiled/worker-app.json', import.meta.url)));
    const scope = combinedDocumentScope(manifest), limit = Date.now() + (process.env.LOCAL_DOCUMENT_EVENTGRID_DEADLETTER === 'true' ? 1500000 : 180000);
    const replacements = [];
    const applySettings = async disabled => {
      const deadline = disabled ? limit : Date.now() + 120000;
      let prior;
      try { prior = await observeNativeWorkerImage({ resourceId: scope.w.app, expectedImage: images.get(references.worker), deadline }); }
      catch (error) { if (disabled) throw error; }
      const parameters = structuredClone(original);
      assert.ok(!parameters.applicationSettings.value.some(item => item.name === 'AzureWebJobs.documentUploaded.Disabled'));
      if (disabled) parameters.applicationSettings.value.push({ name: 'AzureWebJobs.documentUploaded.Disabled', value: 'true' });
      const deploy = createDocumentDeploymentAdapter({ manifest: { ...manifest, deadline },
        requests: { globalstack: (method, path, body) => environment.request(method, path, body,
          { timeoutMs: Math.max(1, Math.min(30000, deadline - Date.now())) }) } });
      await deploy({ target: 'globalstack', step, body: { properties: { mode: 'Incremental', template, parameters } } });
      let timer;
      try { await Promise.race([environment.settle(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Disabled-trigger worker replacement timed out')), Math.max(1, deadline - Date.now()));
      })]); } finally { clearTimeout(timer); }
      const active = await observeNativeWorkerImage({ resourceId: scope.w.app, expectedImage: images.get(references.worker), deadline });
      if (prior) {
        assert.notEqual(active.containerId, prior.containerId);
        await verifyNativeWorkerRetired({ containerId: prior.containerId, deadline });
      }
      replacements.push({ disabled, prior, active, priorRetired: Boolean(prior) });
      const settings = await environment.request('POST', `${scope.w.app}/config/appsettings/list?api-version=2023-12-01`,
        undefined, { timeoutMs: Math.max(1, Math.min(30000, deadline - Date.now())) });
      assert.equal(settings.status, 200);
      assert.equal(settings.body?.properties?.['AzureWebJobs.documentUploaded.Disabled'], disabled ? 'true' : undefined);
    };
    evidence.disabledTriggerQualification = { succeeded: false, replacements, scope: 'Local fault-mechanism qualification only; no Azure or dead-letter assertion credit' };
    const delivery = environment.runtime.storageEventDelivery;
    const before = delivery.diagnostics.length;
    let qualificationError;
    try {
      await applySettings(true);
      const upload = await request('/documents', { method: 'POST', body: Buffer.from('disabledtriggerqualification clean document.'),
        timeoutMs: 30000, headers: { 'content-type': 'text/plain', 'x-document-name': 'disabled-trigger.txt', 'idempotency-key': randomUUID() } });
      assert.equal(upload.status, 202);
      evidence.disabledTriggerQualification.source = upload.body;
      assert.match(upload.body?.correlationId ?? '', /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
      evidence.disabledTriggerQualification.initialDeliveryObservations = delivery.diagnostics.slice(before);
      // The diagnostic subscription watches the same container and still delivers; only the disabled trigger's
      // subscription is qualified.
      const revisions = item => String(item.subscriptionId ?? '').toLowerCase().endsWith('/eventsubscriptions/document-revisions');
      const pending = [...delivery.pending.values()].find(item => {
        try { return revisions(item) && new URL(item.event.data?.url).pathname.endsWith(`/${upload.body.correlationId}/disabled-trigger.txt`)
          && item.event.data?.eTag === upload.body.etag.replace(/^"(.*)"$/, '$1'); } catch { return false; }
      });
      assert.ok(pending, 'The uploaded source has no pending Event Grid delivery to qualify');
      evidence.disabledTriggerQualification.event = pending.event;
      const failureDeadline = Math.min(limit - 60000, Date.now() + 30000);
      for (;;) {
        const observed = delivery.diagnostics.slice(before).filter(item => item.eventId === pending.event.id && revisions(item));
        evidence.disabledTriggerQualification.deliveryObservations = observed;
        assert.ok(!observed.some(item => item.state === 'delivered'), 'Disabled trigger still accepts Event Grid delivery');
        if (observed.some(item => ['retrying', 'exhausted', 'deadletter-pending'].includes(item.state))) break;
        assert.ok(Date.now() < failureDeadline, 'No actual disabled-trigger delivery failure was observed');
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      if (process.env.LOCAL_DOCUMENT_EVENTGRID_DEADLETTER === 'true') {
        for (;;) {
          assert.ok(Date.now() < limit - 30000, 'Event Grid terminal dead-letter deadline exhausted');
          const result = await readDocumentEventGridDeadLetter({ event: pending.event, deadline: limit - 30000,
            request: async (path, options) => {
              const token = await storageToken();
              assert.ok(Date.now() < limit - 30000, 'Dead-letter token refresh exceeded deadline');
              return environment.readEventGridDeadLetter(path, { ...options, token,
                timeoutMs: Math.min(options.timeoutMs, limit - 30000 - Date.now()) });
            } });
          evidence.disabledTriggerQualification.deadLetter = result;
          if (result.found) break;
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
      }
      evidence.disabledTriggerQualification.succeeded = true;
    } catch (error) {
      qualificationError = error;
      evidence.disabledTriggerQualification.failure = safeRunFailure(error, 'disabled-trigger-fault');
      throw error;
    } finally {
      try { await applySettings(false); } catch (restoreError) {
        throw new AggregateError([qualificationError, restoreError].filter(Boolean), 'Disabled-trigger qualification and restoration require review');
      }
      evidence.disabledTriggerQualification.restored = true;
      evidence.disabledTriggerQualification.healthyControl = await verifyDocumentPublicFlow({ request,
        hardDeadline: Date.now() + 60000,
        readCleanEvidence: probe => environment.readEngineEvidence(probe, probe.deadline),
        readRawSearch: probe => verifyDocumentRawSearch({ ...probe, tenantId: config.tenantId,
          request: async (_path, options) => environment.readSearch({ token: await directSearchToken(), body: options.body, timeoutMs: options.timeoutMs }) }) });
    }
  }
  if (process.env.LOCAL_DOCUMENT_FAILURE_QUEUE === 'true') {
    setupStage = 'native-failure-queue';
    const fixtures = await loadDocumentFailureFixtures();
    evidence.failureQueue = await verifyNativeDocumentFailureQueue({ fixture: fixtures.fixtures.find(item => item.name === 'malformed.pdf'),
      request, environment, scope: combinedDocumentScope(manifest), config, workerImage: images.get(references.worker),
      storageToken, deadline: Date.now() + 240000,
      readRawSearch: probe => verifyDocumentRawSearch({ ...probe, tenantId: config.tenantId,
        request: async (_path, options) => environment.readSearch({ token: await directSearchToken(), body: options.body, timeoutMs: options.timeoutMs }) }),
      retainPrivate: capture => writeFile(resolve(directory, `failure-worker-${randomUUID()}.private.json`), JSON.stringify(capture), { mode: 0o600, flag: 'wx' }) });
  }
  if (process.env.LOCAL_DOCUMENT_INFLIGHT_ORDERING === 'true') {
    setupStage = 'inflight-revision-ordering';
    const generated = execFileSync('python3', [fileURLToPath(new URL('./fixtures/document-formats/generate-inflight.py', import.meta.url))],
      { timeout: 10000, maxBuffer: 1024 ** 2, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    const fixtures = JSON.parse(generated).fixtures;
    evidence.inflightFixtureManifestSha256 = createHash('sha256').update(generated).digest('hex');
    const privateDirectory = resolve(directory, 'ordering.private');
    await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
    const observers = createDocumentOrderingObserver({ environment, scope: combinedDocumentScope(manifest), config,
      blobEndpoint: results.data.blobEndpoint.value, workerImage: images.get(references.worker),
      scannerImage: images.get(references.scanner), storageToken, searchToken: directSearchToken,
      retainPrivate: capture => writeFile(resolve(privateDirectory, `${randomUUID()}.json`), JSON.stringify(capture), { mode: 0o600, flag: 'wx' }) });
    evidence.inflightOrderingObservations = [];
    try {
      evidence.inflightOrdering = await verifyDocumentInflightOrdering({ request, fixtures, ...observers,
        deadline: Date.now() + 180000, observe: event => evidence.inflightOrderingObservations.push(event) });
    } catch (error) {
      await writeFile(resolve(privateDirectory, 'failure.private.json'), JSON.stringify({ name: error.name, code: error.code,
        message: error.message, stack: error.stack }), { mode: 0o600, flag: 'wx' });
      throw error;
    }
  }
  if (process.env.LOCAL_DOCUMENT_SCANNER_OUTAGE === 'true') {
    setupStage = 'scanner-unavailable';
    const scope = combinedDocumentScope(manifest), deadline = Date.now() + 300000, restorationDeadline = deadline + 180000;
    const expectedImage = pendingImages.find(([reference]) => reference === references.scanner)[1];
    const rawSearch = probe => verifyDocumentRawSearch({ ...probe, tenantId: config.tenantId,
      request: async (_path, options) => environment.readSearch({ token: await directSearchToken(), body: options.body, timeoutMs: options.timeoutMs }) });
    evidence.scannerOutageObservations = [];
    evidence.scannerOutage = await verifyDocumentScannerUnavailable({ deadline, restorationDeadline,
      ...(process.env.LOCAL_DOCUMENT_DLQ_REPLAY === 'true' ? { readTerminalFailure: async ({ source, receipt, deadline }) => {
        const root = resolve(directory, 'durable-history.private'); await mkdir(root, { recursive: true, mode: 0o700 });
        return environment.readDurableHistory({ processingId: receipt.processingId, uploadKey: source.uploadKey,
          blobVersion: receipt.blobVersion }, deadline,
        capture => writeFile(resolve(root, `${randomUUID()}.json`), JSON.stringify(capture), { mode: 0o600, flag: 'wx' }));
      } } : {}),
      controlEngine: async options => {
        const state = await signalNativeScannerEngine({ ...options, resourceId: scope.c.app, expectedImage });
        evidence.scannerOutageObservations.push({ phase: 'engine-control', at: Date.now(), state }); return state;
      },
      healthyControl: ({ deadline }) => verifyDocumentPublicFlow({ request, hardDeadline: deadline,
        readCleanEvidence: probe => environment.readEngineEvidence(probe, probe.deadline), readRawSearch: rawSearch }),
      uploadSource: async ({ deadline }) => {
        const uploadKey = randomUUID(), bytes = Buffer.from('engineunavailabilityprobe must not be labelled clean while ClamAV is paused.');
        const uploadStartedAt = Date.now();
        const response = await request('/documents', { method: 'POST', body: bytes, timeoutMs: Math.min(30000, deadline - Date.now()),
          headers: { 'content-type': 'text/plain', 'x-document-name': 'engine-outage.txt', 'idempotency-key': uploadKey } });
        const blobUrl = `${results.data.blobEndpoint.value.replace(/\/$/, '')}/landing/${config.tenantId}/${config.allowedPrincipalId}/${uploadKey}/engine-outage.txt`;
        assert.equal(response.body?.documentId, documentIdentity(config.tenantId, blobUrl));
        assert.equal(response.body.sha256, createHash('sha256').update(bytes).digest('hex'));
        return { status: response.status, documentId: response.body.documentId, blobUrl, uploadKey, uploadStartedAt,
          sha256: response.body.sha256, etag: response.body.etag };
      },
      readEventReceipt: source => readDocumentWorkerEventReceipt({ source, deadline: source.deadline,
        storageEndpoint: results.data.blobEndpoint.value, storageResourceId: scope.d.account, tenantId: config.tenantId,
        request: async (path, options) => environment.readDiagnosticBlob(path, { ...options, token: await storageToken() }) }),
      readMetadata: ({ documentId, deadline }) => request(`/documents/${documentId}`, { method: 'GET', timeoutMs: Math.min(15000, deadline - Date.now()) }),
      readFailureState: options => environment.readFailureState(options), readRawSearch: rawSearch,
      observe: event => evidence.scannerOutageObservations.push(event),
    });
    if (process.env.LOCAL_DOCUMENT_DLQ_REPLAY === 'true') {
      setupStage = 'dead-letter-replay';
      const replayDeadline = Date.now() + 240000;
      const privateDirectory = resolve(directory, 'dlq-replay.private');
      await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
      const retainPrivate = capture => writeFile(resolve(privateDirectory, `${randomUUID()}.json`),
        JSON.stringify(capture), { mode: 0o600, flag: 'wx' });
      const durableRequest = (path, options) => environment.requestDurableReplay(path, options, replayDeadline);
      evidence.deadLetterReplay = await verifyDocumentDeadLetterReplay({ outage: evidence.scannerOutage,
        tenantId: config.tenantId, deadline: replayDeadline, retainPrivate,
        readDeadLetter: options => environment.readServiceBusDeadLetter(options),
        readSource: async source => environment.readLandingSource({ path: new URL(source.blobUrl).pathname,
          etag: source.etag, token: await storageToken(), deadline: source.deadline }),
        readInstance: async ({ processingId, deadline }) => verifyDurableInstanceResponse(await durableRequest(
          `/runtime/webhooks/durabletask/instances/${processingId}?showInput=true&showHistory=true&showHistoryOutput=false`,
          { method: 'GET', timeoutMs: Math.min(15000, deadline - Date.now()) })),
        restart: createDocumentDurableRestarter({ request: durableRequest, retainPrivate }),
        readFailureState: source => environment.readFailureState(source),
        readLogicalState: source => environment.readLogicalState(source),
        readEngineEvidence: source => environment.readEngineEvidence({ ...source, kind: 'clean' }, source.deadline),
        readRawSearch: source => rawSearch({ ...source, expectedText: 'engineunavailabilityprobe' }),
      });
    }
    if (process.env.LOCAL_DOCUMENT_NETWORK_DENIAL === 'true') {
      setupStage = 'network-denial';
      const denialDeadline = Date.now() + 300000, networkKeys = { before: randomUUID(), after: randomUUID() };
      evidence.networkDenial = await verifyDocumentNetworkDenial({ deadline: denialDeadline, restorationDeadline: denialDeadline + 180000,
        expectedRole: `${scope.w.service}_worker`,
        healthyControl: ({ phase, deadline }) => verifyDocumentPublicFlow({ request, hardDeadline: deadline, uploadKey: networkKeys[phase],
          readCleanEvidence: probe => environment.readEngineEvidence(probe, probe.deadline), readRawSearch: rawSearch }),
        ...documentWorkerFirewallControls({ scope, request: limit => (method, path, body) =>
          environment.request(method, path, body, { timeoutMs: Math.min(30000, limit - Date.now()) }) }),
        readWorkerDatabase: ({ deadline }) => environment.readWorkerDiagnostic({ route: 'database-diagnostic', deadline }),
        readRoleExists: ({ role, deadline }) => environment.withDocumentDatabase({ deadline }, async pool =>
          ({ exists: (await pool.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount === 1 })),
        readOtherSource: async () => {
          const response = await request(`/documents/${randomUUID()}`, { method: 'GET', timeoutMs: 15000 });
          return { reachable: response.status === 404, status: response.status };
        },
      });
    }
    if (process.env.LOCAL_DOCUMENT_TRANSIENT_RETRY === 'true') {
      setupStage = 'transient-retry';
      const retryDeadline = Date.now() + 240000;
      const privateDirectory = resolve(directory, 'transient-retry.private');
      await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
      evidence.transientRetry = await verifyDocumentTransientRetry({ deadline: retryDeadline,
        restorationDeadline: retryDeadline + 120000,
        controlEngine: options => signalNativeScannerEngine({ ...options, resourceId: scope.c.app, expectedImage }),
        uploadSource: async ({ deadline }) => {
          const uploadKey = randomUUID(), bytes = Buffer.from('transientretryprobe recovered automatically after the scanner returned.');
          const uploadStartedAt = Date.now();
          const response = await request('/documents', { method: 'POST', body: bytes, timeoutMs: Math.min(15000, deadline - Date.now()),
            headers: { 'content-type': 'text/plain', 'x-document-name': 'transient-retry.txt', 'idempotency-key': uploadKey } });
          const blobUrl = `${results.data.blobEndpoint.value.replace(/\/$/, '')}/landing/${config.tenantId}/${config.allowedPrincipalId}/${uploadKey}/transient-retry.txt`;
          assert.equal(response.body?.documentId, documentIdentity(config.tenantId, blobUrl));
          assert.equal(response.body.sha256, createHash('sha256').update(bytes).digest('hex'));
          return { status: response.status, documentId: response.body.documentId, blobUrl, uploadKey, uploadStartedAt,
            sha256: response.body.sha256, etag: response.body.etag };
        },
        readEventReceipt: source => readDocumentWorkerEventReceipt({ source, deadline: source.deadline,
          storageEndpoint: results.data.blobEndpoint.value, storageResourceId: scope.d.account, tenantId: config.tenantId,
          request: async (path, options) => environment.readDiagnosticBlob(path, { ...options, token: await storageToken() }) }),
        readInstance: async ({ processingId, deadline }) => verifyDurableInstanceResponse(await environment.requestDurableReplay(
          `/runtime/webhooks/durabletask/instances/${processingId}?showInput=true&showHistory=true&showHistoryOutput=false`,
          { method: 'GET', timeoutMs: Math.min(15000, deadline - Date.now()) }, deadline)),
        readRecovered: async source => {
          const sql = await environment.readFailureState(source), logical = await environment.readLogicalState(source);
          const engines = await environment.readEngineEvidence({ ...source, kind: 'clean', revisionId: logical.revisionId }, source.deadline);
          const search = await rawSearch({ ...source, revisionId: logical.revisionId, expectedText: 'transientretryprobe' });
          return { sql, logical, engines, search };
        },
        retainPrivate: capture => writeFile(resolve(privateDirectory, `${randomUUID()}.json`),
          JSON.stringify(capture), { mode: 0o600, flag: 'wx' }),
      });
    }
  }
  if (process.env.LOCAL_DOCUMENT_CONCURRENCY === 'true') {
    setupStage = 'concurrent-documents';
    const deadline = Date.now() + 150000;
    evidence.concurrentDocuments = await verifyDocumentConcurrentFlow({ deadline, request, tenantId: config.tenantId,
      uploadKeys: Array.from({ length: 5 }, randomUUID), batchKey: randomUUID(),
      readCleanEvidence: probe => environment.readEngineEvidence(probe, probe.deadline),
      readLogicalState: probe => environment.readLogicalState(probe),
      readRawSearch: probe => verifyDocumentRawSearch({ ...probe,
        request: async (_path, options) => environment.readSearch({ token: await directSearchToken(), body: options.body, timeoutMs: options.timeoutMs }) }),
    });
    assert.equal(evidence.concurrentDocuments.succeeded, true, 'Concurrent document or query checks failed');
  }
  if (process.env.LOCAL_DOCUMENT_AUTHORIZATION_ISOLATION === 'true') {
    setupStage = 'authorization-isolation';
    assert.equal(evidence.concurrentDocuments?.succeeded, true);
    const source = evidence.concurrentDocuments.uploads[0];
    const document = evidence.concurrentDocuments.documents.find(item => item.documentId === source.documentId);
    const deadline = Date.now() + 180000;
    const privateDirectory = resolve(directory, 'authorization.private');
    await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
    const observer = createDocumentAuthorizationObserver({ documentId: source.documentId, revisionId: document.revisionId,
      withDatabase: (options, read) => environment.withDocumentDatabase(options, read),
      requestSearch: async (path, options) => {
        const { deadline: cutoff, ...supplied } = options;
        const token = await directSearchToken(), left = cutoff - Date.now();
        assert.ok(left > 0, 'Authorization Search deadline exhausted');
        return environment.searchRequest(path, { ...supplied, token, timeoutMs: Math.min(supplied.timeoutMs, left) });
      },
      retainPrivate: capture => writeFile(resolve(privateDirectory, `${randomUUID()}.json`), JSON.stringify(capture), { mode: 0o600, flag: 'wx' }) });
    evidence.authorizationIsolationObservations = [];
    evidence.authorizationIsolation = await verifyDocumentAuthorizationIsolation({ documentId: source.documentId,
      revisionId: document.revisionId, query: source.queryTerm, principal: { tenant: config.tenantId, subject: config.allowedPrincipalId, groups: [] },
      request, ...observer, deadline, observe: event => evidence.authorizationIsolationObservations.push(event) });
  }
  if (process.env.LOCAL_DOCUMENT_ROLLBACK === 'true') {
    setupStage = 'application-rollback';
    assert.equal(evidence.concurrentDocuments?.succeeded, true, 'Rollback requires retained document state');
    const scope = combinedDocumentScope(manifest), step = documentDeploymentPlan(manifest, config).find(item => item.stage === 'workerApp');
    const original = step.parameters(results, references);
    const template = JSON.parse(await readFile(new URL('./document-infra/compiled/worker-app.json', import.meta.url)));
    const source = evidence.concurrentDocuments.uploads[0], document = evidence.concurrentDocuments.documents.find(item => item.documentId === source.documentId);
    const deadline = Date.now() + 360000, restorationDeadline = deadline + 240000;
    const rawSearch = probe => verifyDocumentRawSearch({ ...probe, tenantId: config.tenantId,
      request: async (_path, options) => environment.readSearch({ token: await directSearchToken(), body: options.body, timeoutMs: options.timeoutMs }) });
    const retainPrivate = async capture => {
      const root = resolve(directory, 'rollback.private'); await mkdir(root, { recursive: true, mode: 0o700 });
      await writeFile(resolve(root, `${randomUUID()}.json`), JSON.stringify(capture), { mode: 0o600, flag: 'wx' });
    };
    evidence.rollbackImageAncestry = await verifyRollbackImageAncestry({ originalImage: images.get(references.worker), badImage: images.get(references['worker-bad']),
      defectSourceSha256: createHash('sha256').update(await readFile(new URL('./document-app/bad-revision.mjs', import.meta.url))).digest('hex') });
    const originalWorker = await observeNativeWorkerImage({ resourceId: scope.w.app, expectedImage: images.get(references.worker), deadline, retainPrivate });
    let badWorker;
    evidence.applicationRollbackObservations = [];
    evidence.applicationRollback = await verifyDocumentApplicationRollback({ originalImage: references.worker, badImage: references['worker-bad'],
      originalDockerImageId: images.get(references.worker), deadline, restorationDeadline,
      readWorker: async probe => {
        const response = await environment.readPublicationDiagnostic(probe);
        const app = await environment.request('GET', `${scope.w.app}?api-version=2024-11-01`, undefined, { timeoutMs: Math.min(15000, probe.deadline - Date.now()) });
        assert.equal(app.status, 200);
        const runtimeImage = await observeNativeWorkerImage({ resourceId: scope.w.app, expectedImage: images.get(references.worker), deadline: probe.deadline, retainPrivate });
        const retired = badWorker ? await verifyNativeWorkerRetired({ containerId: badWorker.containerId, deadline: probe.deadline }) : undefined;
        return { ...response, imageReference: app.body.properties.siteConfig.linuxFxVersion.replace(/^DOCKER\|/i, ''),
          runtimeImage: { ...runtimeImage, directlyObserved: true, badWorkerRetired: retired?.verified } };
      },
      applyImage: async ({ imageReference, deadline: limit }) => {
        const parameters = structuredClone(original); parameters.imageReference.value = imageReference;
        const applied = await createDocumentDeploymentAdapter({ manifest: { ...manifest, deadline: limit }, requests: {
          globalstack: (method, path, body) => environment.request(method, path, body, { timeoutMs: Math.min(30000, limit - Date.now()) }) } })({
          target: 'globalstack', step, body: { properties: { mode: 'Incremental', template, parameters } } });
        let timer; try { await Promise.race([environment.settle(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Application image replacement did not settle')), Math.max(1, limit - Date.now()));
        })]); } finally { clearTimeout(timer); }
        return applied;
      },
      readBadRevision: async ({ deadline: limit }) => {
        badWorker = await observeNativeWorkerImage({ resourceId: scope.w.app, expectedImage: images.get(references['worker-bad']), deadline: limit, retainPrivate });
        assert.notEqual(badWorker.containerId, originalWorker.containerId);
        assert.equal(badWorker.startupMarkerObserved, true);
        const retired = await verifyNativeWorkerRetired({ containerId: originalWorker.containerId, deadline: limit });
        const response = await environment.readPublicationDiagnostic({ deadline: limit });
        return { directlyObserved: true, imageReference: references['worker-bad'], previousWorkerRetired: retired.verified,
          startupMarker: 'GLOBALSTACK_BAD_REVISION_STARTED=functions-entrypoint-v1', logSha256: badWorker.logSha256,
          functionStatus: response.status, originalWorker, badWorker };
      },
      readRetainedState: async ({ deadline: limit }) => {
        const sql = await environment.readLogicalState({ documentId: source.documentId, deadline: limit });
        assert.deepEqual(sql, document.logical);
        const search = await rawSearch({ documentId: source.documentId, revisionId: document.revisionId, expectedText: source.expectedText, deadline: limit });
        assert.equal(search.succeeded, true);
        return { succeeded: true, documentId: source.documentId, sql, search: { directlyObserved: search.directlyObserved,
          absent: search.absent, documentId: search.documentId, revisionId: search.revisionId } };
      },
      replayRetainedEvent: async ({ deadline: limit }) => environment.readDuplicateEvidence({ documentId: source.documentId, uploadKey: source.uploadKey,
        blobVersion: source.blobVersion, revisionId: document.revisionId, expectedText: source.expectedText,
        fileName: `concurrent-${source.index}.txt` }, limit, storageToken, await directSearchToken()),
      healthyControl: ({ deadline: limit }) => verifyDocumentPublicFlow({ request, hardDeadline: limit,
        readCleanEvidence: probe => environment.readEngineEvidence(probe, probe.deadline), readRawSearch: rawSearch }),
      observe: event => { setupStage = `rollback-${event.phase}`; evidence.applicationRollbackObservations.push(event); },
    });
  }
  if (process.env.LOCAL_PUBLICATION_RECOVERY === 'true') {
    setupStage = 'publication-recovery';
    const workerStep = documentDeploymentPlan(manifest, config).find(step => step.stage === 'workerApp');
    const originalParameters = workerStep.parameters(results, references);
    const template = JSON.parse(await readFile(new URL('./document-infra/compiled/worker-app.json', import.meta.url)));
    const deadline = Date.now() + 240000, restorationDeadline = deadline + 120000;
    const rawSearch = probe => verifyDocumentRawSearch({ ...probe, tenantId: config.tenantId,
      request: async (_path, options) => environment.readSearch({ token: await directSearchToken(), body: options.body, timeoutMs: options.timeoutMs }) });
    evidence.publicationObservations = [];
    evidence.publicationRecovery = await verifyDocumentPublicationRecovery({ deadline, restorationDeadline,
      missingIndex: `missing-${manifest.runId}`,
      applyConfiguration: async ({ searchIndex, restartNonce, deadline: limit }) => {
        const parameters = documentWorkerSettings({ originalParameters, searchIndex, restartNonce });
        const apply = createDocumentDeploymentAdapter({ manifest: { ...manifest, deadline: limit },
          requests: { globalstack: async (method, path, body) => {
            const remaining = limit - Date.now();
            assert.ok(remaining > 0, 'Worker configuration request deadline exhausted');
            const result = await environment.request(method, path, body, { timeoutMs: Math.min(30000, remaining) });
            assert.ok(Date.now() < limit, 'Worker configuration response deadline exhausted'); return result;
          } } });
        const result = await apply({ target: 'globalstack', step: workerStep,
          body: { properties: { mode: 'Incremental', template, parameters } } });
        let timer;
        try { await Promise.race([environment.settle(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Worker replacement deadline exhausted')), Math.max(1, limit - Date.now()));
        })]); } finally { clearTimeout(timer); }
        return result;
      },
      readWorker: probe => environment.readPublicationDiagnostic(probe),
      uploadSource: async ({ deadline: limit }) => {
        assert.ok(Date.now() < limit);
        const bytes = Buffer.from('publicationrecoveryprobe verified publication recovery.');
        const response = await request('/documents', { method: 'POST', body: bytes,
          timeoutMs: Math.min(30000, limit - Date.now()), headers: { 'content-type': 'text/plain',
            'x-document-name': 'recovery.txt', 'idempotency-key': randomUUID() } });
        assert.equal(response.body?.sha256, createHash('sha256').update(bytes).digest('hex')); return response;
      },
      readPublicationState: probe => environment.readPublicationState(probe),
      readDeliveryFailure: probe => environment.readPublicationFailure({ ...probe, getToken: storageToken }),
      readRawSearch: rawSearch,
      readRestartReplay: process.env.LOCAL_DOCUMENT_RESTART_REPLAY === 'true' ? async ({ deadline: limit }) => {
        assert.equal(evidence.concurrentDocuments?.succeeded, true, 'Restart replay requires retained concurrent documents');
        const source = evidence.concurrentDocuments.uploads[0];
        const document = evidence.concurrentDocuments.documents.find(item => item.documentId === source.documentId);
        const replay = await environment.readDuplicateEvidence({ documentId: source.documentId, uploadKey: source.uploadKey,
          blobVersion: source.blobVersion, revisionId: document.revisionId, expectedText: source.expectedText,
          fileName: `concurrent-${source.index}.txt` }, limit, storageToken, await directSearchToken());
        assert.deepEqual(replay.before, document.logical); return replay;
      } : undefined,
      healthyControl: ({ deadline: limit }) => verifyDocumentPublicFlow({ request, hardDeadline: limit,
        readCleanEvidence: probe => environment.readEngineEvidence(probe, probe.deadline), readRawSearch: rawSearch }),
      observe: event => { setupStage = `publication-${event.phase}`; evidence.publicationObservations.push(event); },
    });
  }
  if (process.env.LOCAL_DOCUMENT_REPEAT === 'true') {
    setupStage = 'repeat-apply';
    assert.equal(evidence.concurrentDocuments?.succeeded, true, 'Repeat apply requires retained concurrent documents');
    const plan = documentDeploymentPlan(manifest, config), deadline = Date.now() + 15 * 60000;
    const templates = Object.fromEntries(await Promise.all(plan.map(async step => [step.file,
      JSON.parse(await readFile(new URL(`./document-infra/compiled/${step.file}.json`, import.meta.url)))])));
    const scope = combinedDocumentScope(manifest), source = evidence.concurrentDocuments.uploads[0];
    const document = evidence.concurrentDocuments.documents.find(item => item.documentId === source.documentId);
    const rawSearch = probe => verifyDocumentRawSearch({ ...probe, tenantId: config.tenantId,
      request: async (_path, options) => environment.readSearch({ token: await directSearchToken(), body: options.body, timeoutMs: options.timeoutMs }) });
    evidence.repeatedApply = await verifyDocumentRepeatApply({ plan, templates, images: references, originalResults: results, deadline,
      readInventory: ({ deadline }) => environment.request('GET', `${scope.group}/resources?api-version=2021-04-01`, undefined,
        { timeoutMs: Math.min(30000, deadline - Date.now()) }),
      readRetainedDocument: async ({ deadline }) => {
        const probe = { documentId: source.documentId, tenantId: config.tenantId, sha256: source.expectedSha256, kind: 'clean',
          revisionId: document.revisionId, blobVersion: source.blobVersion, expectedText: source.expectedText, deadline };
        const engines = await environment.readEngineEvidence(probe, deadline), search = await rawSearch(probe);
        return { succeeded: engines.individualEngineVerified && search.succeeded, documentId: source.documentId,
          revisionId: engines.revisionId, blobVersion: engines.blobVersion, engines: engines.engines };
      },
      apply: async ({ step, body, templateSha256, deadline }) => {
        const deploy = createDocumentDeploymentAdapter({ manifest: { ...manifest, deadline }, requests: {
          globalstack: (method, path, body) => environment.request(method, path, body, { timeoutMs: Math.min(30000, deadline - Date.now()) }) } });
        const outcome = await deploy({ target: 'globalstack', step, body, templateSha256 });
        let timer; try { await Promise.race([environment.settle(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Repeated deployment did not settle')), Math.max(1, deadline - Date.now()));
        })]); } finally { clearTimeout(timer); }
        return outcome;
      },
      healthyControl: ({ deadline }) => verifyDocumentPublicFlow({ request, hardDeadline: deadline,
        readCleanEvidence: probe => environment.readEngineEvidence(probe, probe.deadline), readRawSearch: rawSearch }),
    });
  }
  if (process.env.LOCAL_DOCUMENT_INDEXER === 'true') {
    setupStage = 'worker-blob-indexer';
    assert.equal(evidence.concurrentDocuments?.succeeded, true, 'Indexer probe requires observed concurrent upload sources');
    const source = evidence.concurrentDocuments.uploads[0];
    const document = evidence.concurrentDocuments.documents.find(item => item.documentId === source.documentId);
    evidence.blobIndexerObservations = [];
    evidence.blobIndexer = await verifyDocumentBlobIndexer({ source: { ...source, revisionId: document.revisionId },
      runId: manifest.runId, deadline: Date.now() + 180000,
      readProjection: async options => environment.readProjection({ ...options, token: await storageToken() }),
      readWorkerConfiguration: options => environment.readPublicationDiagnostic(options),
      searchRequest: async (path, options) => environment.searchRequest(path, { ...options, token: await directSearchToken() }),
      observe: event => evidence.blobIndexerObservations.push(event),
    });
  }
  if (process.env.LOCAL_DOCUMENT_FAILURE_INPUTS === 'true') {
    setupStage = 'failure-inputs';
    const failureFixtures = await loadDocumentFailureFixtures();
    evidence.failureFixtureManifestSha256 = failureFixtures.manifestSha256;
    evidence.failureInputs = await verifyDocumentFailureInputs({ fixtures: failureFixtures.fixtures,
      uploadKeys: Array.from({ length: 3 }, randomUUID), deadline: Date.now() + 180000, request,
      readFailureState: probe => environment.readFailureState(probe),
      readRawSearch: probe => verifyDocumentRawSearch({ ...probe, tenantId: config.tenantId,
        request: async (_path, options) => environment.readSearch({ token: await directSearchToken(), body: options.body, timeoutMs: options.timeoutMs }) }),
    });
    assert.equal(evidence.failureInputs.succeeded, true, 'Failure input checks failed');
  }
  if (process.env.LOCAL_DOCUMENT_ATOMICITY === 'true') {
    setupStage = 'sql-atomicity';
    const uploadKey = randomUUID(), deadline = Date.now() + 240000, restorationDeadline = deadline + 120000;
    const blobUrl = `${results.data.blobEndpoint.value.replace(/\/$/, '')}/landing/${config.tenantId}/${config.allowedPrincipalId}/${uploadKey}/atomicity.txt`;
    const documentId = documentIdentity(config.tenantId, blobUrl);
    const injected = documentAtomicityFault({ runId: manifest.runId, tenantId: config.tenantId,
      documentId, uploadKey, workerRole: `gs${manifest.runId}_worker` });
    const withDatabase = (limit, readOnly, read) => environment.withDocumentDatabase({ deadline: limit, readOnly }, read);
    const rawSearch = probe => verifyDocumentRawSearch({ ...probe, tenantId: config.tenantId,
      request: async (_path, options) => environment.readSearch({ token: await directSearchToken(), body: options.body, timeoutMs: options.timeoutMs }) });
    evidence.atomicityObservations = [];
    evidence.atomicity = await verifyDocumentAtomicity({ expectedDocumentId: documentId, deadline, restorationDeadline,
      fault: { install: ({ deadline: limit }) => withDatabase(limit, false, pool => injected.install(pool, { deadline: limit })),
        read: ({ deadline: limit }) => withDatabase(limit, true, pool => injected.read(pool)),
        remove: ({ deadline: limit }) => withDatabase(limit, false, pool => injected.remove(pool, { deadline: limit })) },
      uploadSource: async ({ deadline: limit }) => {
        const bytes = Buffer.from('atomicityprobe verified transaction rollback.');
        const response = await request('/documents', { method: 'POST', body: bytes,
          timeoutMs: Math.min(30000, limit - Date.now()), headers: { 'content-type': 'text/plain',
            'x-document-name': 'atomicity.txt', 'idempotency-key': uploadKey } });
        assert.equal(response.body?.sha256, createHash('sha256').update(bytes).digest('hex')); return response;
      },
      readState: probe => withDatabase(probe.deadline, true, pool => readDocumentAtomicityState({ pool,
        tenantId: config.tenantId, documentId: probe.documentId })), readRawSearch: rawSearch,
      healthyControl: ({ deadline: limit }) => verifyDocumentPublicFlow({ request, hardDeadline: limit,
        readCleanEvidence: probe => environment.readEngineEvidence(probe, probe.deadline), readRawSearch: rawSearch }),
      observe: event => evidence.atomicityObservations.push(event),
    });
  }
  if (process.env.LOCAL_DOCUMENT_BROKEN_ROLE === 'true') {
    setupStage = 'broken-search-role';
    const scope = combinedDocumentScope(manifest), deadline = Date.now() + 240000, restorationDeadline = deadline + 120000;
    const identity = await environment.request('GET', `${scope.w.identity}?api-version=2023-01-31`);
    assert.equal(identity.status, 200);
    const assignmentId = `${scope.s.search}/providers/Microsoft.Authorization/roleAssignments/${manifest.searchRoles[1]}`;
    const rawSearch = probe => verifyDocumentRawSearch({ ...probe, tenantId: config.tenantId,
      request: async (_path, options) => environment.readSearch({ token: await directSearchToken(), body: options.body, timeoutMs: options.timeoutMs }) });
    evidence.brokenRoleObservations = [];
    const failureAttemptCache = new Map();
    evidence.brokenRole = await verifyDocumentBrokenRole({ deadline, restorationDeadline,
      ...(roleRequiredAttempt === undefined ? {} : { requiredAttemptIndex: Number(roleRequiredAttempt) }),
      inventorySource: 'authoritative-native-store',
      expected: { id: assignmentId, scope: scope.s.search, principalId: identity.body.properties.principalId,
        roleDefinitionId: `/subscriptions/${manifest.subscription}/providers/Microsoft.Authorization/roleDefinitions/8ebe5a00-799e-43f5-93ac-243d3dce84a7`,
        description: `globalstack-production-scenarios:${manifest.runId}` },
      assignmentRequest: ({ method, body, deadline: limit }) => environment.request(method,
        `${assignmentId}?api-version=2022-04-01`, body, { timeoutMs: Math.min(30000, limit - Date.now()) }),
      // This is operator inspection of the store used by native authorization,
      // not evidence for the role-assignment collection HTTP contract.
      readAssignmentInventory: async () => ({ status: 200, body: { value: [...environment.store.resources.values()].filter(resource => {
        if (resource.type?.toLowerCase() !== 'microsoft.authorization/roleassignments') return false;
        const grantScope = resource.properties?.scope?.toLowerCase();
        assert.ok(grantScope, 'Native role assignment has no scope');
        const target = `${scope.s.search}/indexes/documents`.toLowerCase();
        return target === grantScope || target.startsWith(`${grantScope}/`);
      }) } }),
      healthyControl: ({ deadline }) => verifyDocumentPublicFlow({ request, hardDeadline: deadline,
        readCleanEvidence: probe => environment.readEngineEvidence(probe, probe.deadline), readRawSearch: rawSearch }),
      uploadSource: async ({ deadline: limit }) => {
        const uploadKey = randomUUID(), expectedText = `roleprobe${uploadKey.replaceAll('-', '')} tests worker authorization recovery.`;
        const response = await request('/documents', { method: 'POST', body: Buffer.from(expectedText),
          timeoutMs: Math.min(30000, limit - Date.now()), headers: { 'content-type': 'text/plain',
            'x-document-name': 'role-recovery.txt', 'idempotency-key': uploadKey } });
        const blobUrl = `${results.data.blobEndpoint.value.replace(/\/$/, '')}/landing/${config.tenantId}/${config.allowedPrincipalId}/${uploadKey}/role-recovery.txt`;
        assert.equal(response.body?.documentId, documentIdentity(config.tenantId, blobUrl));
        return { ...response, expectedText };
      },
      readPublicationState: probe => environment.readPublicationState(probe),
      readDeliveryFailure: probe => environment.readPublicationFailureAttempts({ ...probe, cache: failureAttemptCache, getToken: storageToken }),
      readRawSearch: rawSearch,
      observe: event => evidence.brokenRoleObservations.push(event),
    });
  }
  if (process.env.LOCAL_DOCUMENT_BROKEN_DATABASE === 'true') {
    setupStage = 'broken-database';
    const scope = combinedDocumentScope(manifest), step = documentDeploymentPlan(manifest, config).find(item => item.stage === 'workerApp');
    const template = JSON.parse(await readFile(new URL('./document-infra/compiled/worker-app.json', import.meta.url)));
    const original = step.parameters(results, references), deadline = Date.now() + 480000, restorationDeadline = deadline + 240000;
    const rawSearch = probe => verifyDocumentRawSearch({ ...probe, tenantId: config.tenantId,
      request: async (_path, options) => environment.readSearch({ token: await directSearchToken(), body: options.body, timeoutMs: options.timeoutMs }) });
    evidence.brokenDatabaseObservations = [];
    evidence.brokenDatabase = await verifyDocumentBrokenDatabase({ deadline, restorationDeadline,
      missingDatabase: `missing_${manifest.runId}`, expectedRole: `${scope.w.service}_worker`,
      healthyControl: ({ deadline }) => verifyDocumentPublicFlow({ request, hardDeadline: deadline,
        readCleanEvidence: probe => environment.readEngineEvidence(probe, probe.deadline), readRawSearch: rawSearch }),
      applyDatabase: async ({ database, deadline: limit }) => {
        const apply = createDocumentDeploymentAdapter({ manifest: { ...manifest, deadline: limit }, requests: {
          globalstack: (method, path, body) => {
            assert.ok(Date.now() < limit, 'Database configuration deadline exhausted');
            return environment.request(method, path, body, { timeoutMs: Math.min(30000, limit - Date.now()) });
          } } });
        const result = await apply({ target: 'globalstack', step, body: { properties: { mode: 'Incremental', template,
          parameters: documentWorkerDatabaseSettings({ originalParameters: original, database }) } } });
        let timer;
        try { await Promise.race([environment.settle(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Database worker replacement deadline exhausted')), Math.max(1, limit - Date.now()));
        })]); } finally { clearTimeout(timer); }
        return result;
      },
      readDatabaseSetting: options => environment.readWorkerDatabaseSetting(options),
      readWorker: options => environment.readPublicationDiagnostic(options),
      readDatabase: options => environment.readDatabaseDiagnostic(options),
      readMissingDatabase: ({ database, deadline }) => environment.withDocumentDatabase({ deadline }, async pool => {
        const result = await pool.query('SELECT datname FROM pg_database WHERE datname=$1', [database]);
        return { database, absent: result.rows.length === 0 };
      }),
      uploadSource: async ({ deadline }) => {
        const uploadKey = randomUUID(), bytes = Buffer.from('brokendatabaseprobe must not complete while its reference is wrong.');
        const uploadStartedAt = Date.now();
        const response = await request('/documents', { method: 'POST', body: bytes, timeoutMs: Math.min(30000, deadline - Date.now()),
          headers: { 'content-type': 'text/plain', 'x-document-name': 'broken-database.txt', 'idempotency-key': uploadKey } });
        const blobUrl = `${results.data.blobEndpoint.value.replace(/\/$/, '')}/landing/${config.tenantId}/${config.allowedPrincipalId}/${uploadKey}/broken-database.txt`;
        assert.equal(response.body?.documentId, documentIdentity(config.tenantId, blobUrl));
        assert.equal(response.body.sha256, createHash('sha256').update(bytes).digest('hex'));
        return { status: response.status, documentId: response.body.documentId, blobUrl, uploadKey, uploadStartedAt,
          sha256: response.body.sha256, etag: response.body.etag };
      },
      readEventReceipt: source => readDocumentWorkerEventReceipt({ source, deadline: source.deadline,
        storageEndpoint: results.data.blobEndpoint.value, storageResourceId: results.data.accountId.value, tenantId: config.tenantId,
        request: async (path, options) => environment.readDiagnosticBlob(path, { ...options, token: await storageToken() }) }),
      readAbsence: async probe => environment.readExcludedSource({ ...probe, searchToken: await directSearchToken() }),
      observe: event => evidence.brokenDatabaseObservations.push(event),
    });
  }
  for (const filterMode of ['broken-filter', 'event-filter-drift']) {
    if (process.env[filterMode === 'broken-filter' ? 'LOCAL_DOCUMENT_BROKEN_FILTER' : 'LOCAL_DOCUMENT_EVENT_DRIFT'] === 'true') {
      const key = filterMode === 'broken-filter' ? 'brokenFilter' : 'eventFilterDrift';
      const verify = filterMode === 'broken-filter' ? verifyDocumentBrokenFilter : verifyDocumentEventFilterDrift;
      setupStage = filterMode;
      const scope = combinedDocumentScope(manifest), step = documentDeploymentPlan(manifest, config).find(item => item.stage === 'events');
      const template = JSON.parse(await readFile(new URL('./document-infra/compiled/document-events.json', import.meta.url)));
      const original = step.parameters(results, references), deadline = Date.now() + 480000, restorationDeadline = deadline + 240000;
      const rawSearch = probe => verifyDocumentRawSearch({ ...probe, tenantId: config.tenantId,
        request: async (_path, options) => environment.readSearch({ token: await directSearchToken(), body: options.body, timeoutMs: options.timeoutMs }) });
      evidence[`${key}Observations`] = [];
      const applyFilter = async ({ subjectBeginsWith, deadline: limit, originalOnly = false }) => {
          const parameters = originalOnly ? structuredClone(original) : { ...structuredClone(original), eventContainerName: { value: subjectBeginsWith.split('/')[4] } };
          const templateSha256 = createHash('sha256').update(JSON.stringify(template)).digest('hex');
          const parametersSha256 = createHash('sha256').update(JSON.stringify(parameters)).digest('hex');
          const apply = createDocumentDeploymentAdapter({ manifest: { ...manifest, deadline: limit },
            requests: { globalstack: async (method, path, body) => {
              assert.ok(Date.now() < limit, 'Filter apply deadline exhausted');
              const response = await environment.request(method, path, body, { timeoutMs: Math.min(30000, limit - Date.now()) });
              evidence[`${key}Observations`].push({ phase: 'filter-iac-request', method, path, templateSha256, parametersSha256, status: response.status }); return response;
            } } });
          return apply({ target: 'globalstack', step, body: { properties: { mode: 'Incremental', template,
            parameters } } });
        };
      evidence[key] = await verify({ deadline, restorationDeadline, settlingMs: 120000, workerId: scope.w.app,
        wrongPrefix: `/blobServices/default/containers/missing-${manifest.runId}/blobs/`,
        healthyControl: ({ deadline }) => verifyDocumentPublicFlow({ request, hardDeadline: deadline,
          readCleanEvidence: probe => environment.readEngineEvidence(probe, probe.deadline), readRawSearch: rawSearch }),
        applyFilter,
        applyOriginal: ({ deadline }) => applyFilter({ deadline, originalOnly: true }),
        putSubscription: ({ body, deadline }) => environment.request('PUT', `${scope.d.eventSubscription}?api-version=2025-02-15`, body,
          { timeoutMs: Math.min(30000, deadline - Date.now()) }),
        readFilter: ({ deadline }) => {
          assert.ok(Date.now() < deadline, 'Filter read deadline exhausted');
          return environment.request('GET', `${scope.d.eventSubscription}?api-version=2025-02-15`, undefined,
            { timeoutMs: Math.min(30000, deadline - Date.now()) });
        },
        uploadSource: async ({ deadline }) => {
          const uploadKey = randomUUID(), bytes = Buffer.from('brokenfilterprobe must not enter processing.');
          const response = await request('/documents', { method: 'POST', body: bytes, timeoutMs: Math.min(30000, deadline - Date.now()),
            headers: { 'content-type': 'text/plain', 'x-document-name': 'broken-filter.txt', 'idempotency-key': uploadKey } });
          const blobUrl = `${results.data.blobEndpoint.value.replace(/\/$/, '')}/landing/${config.tenantId}/${config.allowedPrincipalId}/${uploadKey}/broken-filter.txt`;
          assert.equal(response.body?.documentId, documentIdentity(config.tenantId, blobUrl));
          assert.equal(response.body.sha256, createHash('sha256').update(bytes).digest('hex'));
          return { status: response.status, documentId: response.body.documentId, blobUrl, uploadKey,
            sha256: response.body.sha256, etag: response.body.etag };
        },
        readAbsence: async probe => environment.readExcludedSource({ ...probe, searchToken: await directSearchToken() }),
        observe: event => evidence[`${key}Observations`].push(event),
      });
    }
  }
  setupStage = 'filter-denial';
  const scope = combinedDocumentScope(manifest), filterDeadline = Date.now() + 180000;
  evidence.filterObservations = [];
  evidence.filterDenial = await verifyDocumentFilterDenial({ deadline: filterDeadline,
    storageEndpoint: `https://${scope.w.service}docs.blob.core.windows.net/`, tenantId: config.tenantId, workerId: scope.w.app,
    readFilter: () => environment.request('GET', `${scope.d.eventSubscription}?api-version=2025-02-15`, undefined,
      { timeoutMs: Math.min(30000, filterDeadline - Date.now()) }),
    positiveControl: ({ deadline }) => verifyDocumentPublicFlow({ request, hardDeadline: deadline,
      readCleanEvidence: probe => environment.readEngineEvidence(probe, probe.deadline),
      readRawSearch: probe => verifyDocumentRawSearch({ ...probe, tenantId: config.tenantId,
        request: async (_path, options) => environment.readSearch({ token: await directSearchToken(), body: options.body, timeoutMs: options.timeoutMs }) }) }),
    ...environment.excludedBlobOperations({ getToken: storageToken, deadline: filterDeadline }),
    readState: async probe => environment.readExcludedSource({ ...probe, searchToken: await directSearchToken() }),
    observe: event => { setupStage = `filter-${event.phase}`; evidence.filterObservations.push(event); },
  });
  setupStage = 'document-formats';
  const formats = await loadDocumentFormatFixtures();
  evidence.formatFixtureManifestSha256 = formats.manifestSha256;
  evidence.formatFixtureGeneratorImageConfigId = formats.generatorImageConfigId;
  evidence.formatProbes = await verifyDocumentFormatFlow({ fixtures: formats.fixtures, request,
    readCleanEvidence: probe => environment.readEngineEvidence(probe, probe.deadline) });
  evidence.detectionProbes = {};
  for (const kind of ['yara', 'clamav']) {
    const probe = await verifyDocumentPublicDetection({ request, kind });
    const quarantined = await environment.readQuarantine({ ...probe, token: await storageToken() });
    assert.equal(quarantined.status, 200, 'Quarantined document is unavailable through Blob API');
    assert.equal(quarantined.bodySha256, probe.sha256, 'Quarantined bytes differ from the uploaded fixture');
    const engineEvidence = await environment.readEngineEvidence({ ...probe, kind });
    evidence.detectionProbes[kind] = { ...probe, ...engineEvidence, quarantineVerified: true, quarantineReadStatus: quarantined.status };
  }
  if (recording) {
    await recording.mark('flow');
    // Update: a tag change on the document storage account, visible on the resource and in its change history.
    const current = await environment.request('GET', `${recordedData}?api-version=2023-05-01`);
    const updated = await environment.request('PATCH', `${recordedData}?api-version=2023-05-01`, { tags: { ...(current.body?.tags ?? {}), portal: 'updated' } });
    evidence.portalUpdate = { status: updated.status };
    await recording.mark('updated', { settleMs: 2500 });
  }
} catch (error) {
  evidence.error = 'Combined local run failed; inspect the retained stage classification';
  evidence.failure = safeRunFailure(error, setupStage); process.exitCode = 1;
  console.error(describeDocumentFailure('Document scenario', evidence.failure));
  const detail = (value, depth = 0) => value && depth < 4 ? {
    name: String(value.name ?? 'Error').slice(0, 128), code: String(value.code ?? '').slice(0, 128),
    message: String(value.message ?? '').slice(0, 8192), stack: String(value.stack ?? '').slice(0, 32768),
    cause: detail(value.cause, depth + 1),
    errors: Array.isArray(value.errors) ? value.errors.slice(0, 8).map(item => detail(item, depth + 1)) : undefined,
  } : undefined;
  // Preserve operator diagnostics privately; public results keep bounded classifications.
  try { await writeFile(resolve(directory, 'failure.private.json'), JSON.stringify({ stage: setupStage, error: detail(error) }, null, 2) + '\n',
    { mode: 0o600, flag: 'wx' }); } catch { /* Diagnostics cannot prevent teardown. */ }
}
finally {
  if (environment) {
    try { evidence.cleanup = await cleanupCombinedDocument(manifest, environment.request, { timeoutMs: 120000 }); }
    catch (error) { evidence.cleanupError = 'Local resource cleanup failed'; evidence.cleanupFailure = safeRunFailure(error, 'resource-cleanup'); process.exitCode = 1; }
    if (recording) {
      try { await recording.page.locator('.tabs button[data-tab="changes"]').click(); await recording.mark('deleted', { settleMs: 4000 }); evidence.portalRecording = await recording.stop(); }
      catch (error) { evidence.portalRecordingError = String(error.message).slice(0, 300); }
    }
    try { await environment.dispose(); evidence.nativeCleanup = true; }
    catch (error) { evidence.nativeCleanupError = 'Native container cleanup failed'; evidence.nativeCleanupFailure = safeRunFailure(error, 'native-cleanup'); process.exitCode = 1; }
  }
  if (environment?.serviceBusBackendReport) evidence.serviceBusBackend = environment.serviceBusBackendReport;
  if (environment?.runtimeLogCaptures) evidence.runtimeLogCaptures = environment.runtimeLogCaptures;
  if (process.env.LOCAL_DOCUMENT_TRACE === 'true' && !evidence.failure) {
    try {
      evidence.runtimeTrace = await verifyNativeDocumentLogTrace({ directory: resolve(directory, 'runtime-logs.private'),
        captures: evidence.runtimeLogCaptures, flow: evidence.publicFlow });
    } catch (error) {
      evidence.runtimeTrace = { succeeded: false, ...safeRunFailure(error, 'runtime-log-trace') }; process.exitCode = 1;
    }
  }
  if (process.env.LOCAL_DOCUMENT_QUEUE_TIMING === 'true') {
    try {
      await writeFile(resolve(directory, 'queue-timing.private.json'), JSON.stringify({ overflow: queueTimingOverflow, observations: queueTiming }),
        { mode: 0o600, flag: 'wx' });
    } catch { evidence.queueTimingCaptureFailed = true; process.exitCode = 1; }
  }
  evidence.completedAt = new Date().toISOString();
  await writeFile(resolve(directory, 'result.json'), JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
}
console.log(JSON.stringify({ directory, ...evidence }));
