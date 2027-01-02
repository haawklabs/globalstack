import { readDocumentPublicationFailureAttempts } from './document-publication-failure-attempts.mjs';
import { createDurableNativeServiceBusBackend } from './service-bus-durable-native-backend.mjs';
import { verifyDurableInstanceResponse } from './document-durable-response.mjs';
import { readDocumentDurableHistory } from './document-durable-history.mjs';
import { createNativeRuntimeLogCapture } from './document-native-log-capture.mjs';
import { assertWorkloadRunning, documentPostgresImage, documentTenant } from './document-preflight.mjs';
import { readDocumentFailureState } from './document-failure-inputs.mjs';
import { waitForNativePostgres } from './native-postgres-readiness.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { isIP } from 'node:net';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { readDocumentPublicationState } from './document-publication-state.mjs';
import { verifyDocumentDuplicateDelivery, readDocumentLogicalState } from './document-duplicate-delivery.mjs';
import { verifyDocumentRawSearch } from './document-raw-search.mjs';
import { verifyDocumentEngineEvidence } from './document-engine-evidence.mjs';
import { ResourceStore } from '../../packages/core/src/resource-store.mjs';
import { createArmServer } from '../../packages/azure-control-plane/src/server.mjs';
import { createEmulatorRuntime } from '../../packages/azure-data-plane/src/emulator-runtime.mjs';
import { createManagedIdentityService } from '../../packages/azure-data-plane/src/managed-identity-service.mjs';
import { createDockerFunctionsProvisioner } from '../../packages/azure-data-plane/src/docker-functions-provisioner.mjs';
import { createNativeFunctionsPlatform } from '../../packages/azure-data-plane/src/native-functions-platform.mjs';
import { createDockerContainerAppProvisioner } from '../../packages/azure-data-plane/src/docker-container-app-provisioner.mjs';
import { createNativeContainerAppPlatform } from '../../packages/azure-data-plane/src/native-container-app-platform.mjs';
import { createFlowRecorder } from '../../packages/azure-data-plane/src/flow-recorder.mjs';
import { workloadOwnerArgs } from '../../packages/azure-data-plane/src/workload-owner.mjs';
import { createPortalServer } from '../../packages/azure-data-plane/src/portal-router.mjs';
import { installLocalPostgresPrincipalCatalog, createLocalPostgresAdministrator,
  createLocalPostgresPrincipalResolver } from '../../packages/azure-data-plane/src/local-postgres-principals.mjs';
import { provisionDocumentSearch } from './document-app/search-provision.mjs';
import { bootstrapDocumentDatabase } from './document-app/database-bootstrap.mjs';
import { combinedDocumentScope } from './document-combined-cleanup.mjs';
import { httpExchange } from './http-exchange.mjs';
import { readLandingInventory } from './document-landing-inventory.mjs';
import { createDeadlineRequest } from './deadline-request.mjs';
import { readDurableHostKey, verifyDocumentDurableEvidence } from './document-durable-evidence.mjs';
import { readDurableSourceAbsence, readSqlSourceAbsence, readSearchSourceAbsence } from './document-source-absence.mjs';

// The scenarios keep the development-host disk floor.
process.env.GLOBALSTACK_MIN_FREE_DISK_GIB ??= '40';
import { createExcludedBlobOperations } from './document-excluded-blob.mjs';

// Runtime adaptation belongs outside the deployment templates. The same ARM
// settings and registry digests can then be supplied to Azure and this runtime.
export async function createDocumentNativeEnvironment({ manifest, config, directory, images,
  publisherTrust, ingressTrust, observeQueueTiming, captureRuntimeLogs = false, enableDurableServiceBus = false, licensed = false, observe = () => {} }) {
  const logCapture = captureRuntimeLogs ? createNativeRuntimeLogCapture({ directory: resolve(directory, 'runtime-logs.private') }) : undefined;
  const setupStage = stage => observe({ surface: 'native-setup', stage });
  setupStage('native-identity');
  const scope = combinedDocumentScope(manifest);
  assert.ok(images instanceof Map);
  assert.equal(process.env.GLOBALSTACK_AZURE_SUBSCRIPTION_ID ?? '00000000-0000-0000-0000-000000000000', manifest.subscription);
  assert.equal(documentTenant(process.env), config.tenantId, 'Runtime and ARM identity tenants must agree');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const store = new ResourceStore();
  const identity = await createManagedIdentityService({ store, tenantId: config.tenantId,
    subscriptionIds: [manifest.subscription], applicationAudiences: [config.scannerAudience],
    audiences: ['https://storage.azure.com', 'https://storage.azure.com/',
      ...(scope.keyVault ? ['https://vault.azure.net', 'https://vault.azure.net/'] : []),
      'https://ossrdbms-aad.database.windows.net', 'https://search.azure.com', 'https://search.azure.com/',
      ...(enableDurableServiceBus ? ['https://servicebus.azure.net', 'https://servicebus.azure.net/'] : [])] });
  let runtime, arm, search, blob, frontDoor, frontDoorDirectory, backend, delegated, databaseContainer, durableBus, durableBusStart, portal;
  const flow = createFlowRecorder({ limit: 5000 });
  const origins = new Map();
  const postgresBackend = () => ({ ...delegated, mapDatabase: (_, name) => name,
    resolvePrincipal: createLocalPostgresPrincipalResolver(backend) });
  const dispose = async () => {
    const failures = [];
    try { if (runtime) await runtime.dispose(); } catch (error) { failures.push(error); }
    if (durableBusStart) try { const bus = await durableBusStart; await bus.dispose(); } catch (error) { failures.push(error); }
    try { identity.dispose(); } catch (error) { failures.push(error); }
    for (const server of [arm, search, blob, frontDoor, portal]) if (server?.listening) {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    }
    if (databaseContainer) {
      try { execFileSync('docker', ['rm', '-f', databaseContainer], { stdio: 'ignore', timeout: 30000 }); databaseContainer = null; }
      catch (error) { failures.push(error); }
    }
    if (frontDoorDirectory) {
      try { await rm(frontDoorDirectory, { recursive: true, force: true }); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Document native environment cleanup incomplete');
  };
  try {
    setupStage('native-runtime');
    const ingressPlatform = createNativeContainerAppPlatform({ identityService: identity, store,
      storageRouter: () => runtime.storageRouter, searchRouter: () => runtime.searchRouter,
      blobEndpoints: ['STORAGE_ENDPOINT'], searchEndpoints: ['SEARCH_ENDPOINT'], postgresBackend,
      ...(ingressTrust ? { entraJwks: { tenantId: config.tenantId, keys: ingressTrust.jwks.keys } } : {}), flow, observe });
    const preparePlatform = createNativeFunctionsPlatform({ identityService: identity, store,
      storageRouter: () => runtime.storageRouter, searchRouter: () => runtime.searchRouter,
      containerAppRouter: () => runtime.containerAppRouter, postgresBackend,
      keyVaultRouter: () => runtime.keyVaultRouter, keyVaultEndpoints: scope.keyVault ? ['KEY_VAULT_ENDPOINT'] : [],
      blobEndpoints: ['STORAGE_ENDPOINT'], searchEndpoints: ['SEARCH_ENDPOINT'],
      ...(enableDurableServiceBus ? { serviceBusEndpoints: ['FAILURES_NAMESPACE'],
        serviceBusBackend: async ({ namespaceId }) => {
          assert.equal(namespaceId.toLowerCase(), scope.namespace.toLowerCase());
          durableBusStart ??= createDurableNativeServiceBusBackend({ directory: resolve(directory, 'service-bus.private'), namespaceId, resourceStore: store });
          durableBus = await durableBusStart; return durableBus;
        } } : {}),
      containerAppEndpoints: ['SCANNER_ENDPOINT'], flow, observe });
    const licensedServices = licensed ? (await import('./document-licensed-services.mjs')).createDocumentLicensedServices({ store, directory, manifest, trust: identity.trust }) : null;
    runtime = createEmulatorRuntime({ store, flow, messaging: licensedServices?.messaging, azureSqlEngines: licensedServices?.azureSqlEngines, observeQueueTiming, keyVaultTokenTrusts: scope.keyVault ? [identity.trust] : [], storageTokenTrusts: [identity.trust, ...(publisherTrust ? [publisherTrust] : [])],
      searchTokenTrusts: [identity.trust, ...(publisherTrust ? [publisherTrust] : [])],
      containerAppTokenTrusts: [{ ...identity.trust,
        configurationIssuer: `https://login.microsoftonline.com/${config.tenantId}/v2.0` },
      ...(ingressTrust ? [ingressTrust] : [])],
      nativeFunctionsProvisioner: input => createDockerFunctionsProvisioner({ images,
        directory: resolve(directory, 'workers.private'), retainLogs: logCapture?.retainLogs, preparePlatform })(input),
      nativeContainerAppProvisioner: async input => {
        const worker = await createDockerContainerAppProvisioner({ images,
          directory: resolve(directory, 'container-apps.private'), retainLogs: logCapture?.retainLogs, preparePlatform: args =>
            args.resource.name.endsWith('-ingress') ? ingressPlatform(args)
              : { env: {}, extraHosts: [], mounts: [], async dispose() {} } })(input);
        origins.set(input.resource.id.toLowerCase(), worker.origin);
        return worker;
      } });
    arm = createArmServer({ store, onResourcePut: runtime.syncResource,
      onResourceDelete: runtime.unsyncResource, functionsRouter: runtime.functionsRouter });
    await new Promise((done, fail) => { arm.once('error', fail); arm.listen(0, '127.0.0.1', done); });
    portal = createPortalServer({ store, activityLogStore: runtime.activityLogStore, flow });
    await new Promise((done, fail) => { portal.once('error', fail); portal.listen(Number(process.env.GLOBALSTACK_PORTAL_PORT ?? 0), '127.0.0.1', done); });
    observe({ surface: 'native-setup', stage: 'portal', url: `http://127.0.0.1:${portal.address().port}/` });
        search = createServer(runtime.searchRouter.handler());
    await new Promise((done, fail) => { search.once('error', fail); search.listen(0, '127.0.0.1', done); });
    blob = createServer(runtime.storageRouter.blobHandler());
    await new Promise((done, fail) => { blob.once('error', fail); blob.listen(0, '127.0.0.1', done); });
    const request = async (method, path, body, options = {}) => {
      const result = await httpExchange(`http://127.0.0.1:${arm.address().port}${path}`,
        { ...options, method, body, headers: { authorization: 'Bearer globalstack-local-token' } });
      return result;
    };
    setupStage('native-arm-group');
    assert.equal((await request('PUT', `${scope.group}?api-version=2022-09-01`, { location: manifest.groupLocation ?? config.location })).status, 201);
    const containerName = `gs-combined-db-${manifest.runId}`;
    const password = randomBytes(32).toString('hex');
    setupStage('native-database-start');
    execFileSync('docker', ['run', '-d', '--rm', '--name', containerName,
      '--label', 'globalstack.experiment=document-combined', ...workloadOwnerArgs(), '--memory', '512m', '--cpus', '2', '--pids-limit', '128',
      '--tmpfs', '/var/lib/postgresql/data:rw,size=268435456', '-p', '127.0.0.1::5432',
      '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_USER=pilot', '-e', 'POSTGRES_DB=documents', documentPostgresImage],
    { env: { ...process.env, POSTGRES_PASSWORD: password }, stdio: 'ignore', timeout: 30000 });
    databaseContainer = containerName;
    const info = JSON.parse(execFileSync('docker', ['inspect', databaseContainer], { encoding: 'utf8' }))[0];
    backend = { host: '127.0.0.1', port: Number(info.NetworkSettings.Ports['5432/tcp'][0].HostPort), user: 'pilot', password };
    setupStage('native-database-readiness');
    await waitForNativePostgres({ backend, deadline: Date.now() + 30000,
      observe: outcome => observe({ surface: 'native-setup', stage: 'native-database-readiness', ...outcome }) });
    runtime.relationalBackends.postgresEndpoint = { protocol: 'postgres:', ...backend, database: 'postgres' };
    setupStage('native-principal-bootstrap');
    await installLocalPostgresPrincipalCatalog(backend);
    delegated = await createLocalPostgresAdministrator(backend, {
      user: 'pilot-admin', password: randomBytes(32).toString('hex'), database: 'documents' });
    setupStage('native-ready');
    return { request, runtime, licensedProbe: licensedServices && (options => licensedServices.probe({ ...options, request })), identity, store, origins, dispose, flow, portalUrl: `http://127.0.0.1:${portal.address().port}/`, runtimeLogCaptures: logCapture?.captures,
      get serviceBusBackendReport() { return durableBus?.report; },
      async readServiceBusDeadLetter(options) { assert.ok(durableBus); return durableBus.readDeadLetter(options); },
      async requestDurableReplay(path, options, deadline) {
        const read = /^\/runtime\/webhooks\/durabletask\/instances\/[a-f0-9]{64}\?showInput=true&showHistory=true&showHistoryOutput=false$/;
        const restart = /^\/runtime\/webhooks\/durabletask\/instances\/[a-f0-9]{64}\/restart\?restartWithNewInstanceId=false$/;
        assert.ok((options.method === 'GET' && read.test(path)) || (options.method === 'POST' && restart.test(path)));
        assert.equal(options.body, undefined);
        assert.ok(Date.now() < deadline);
        const key = await readDurableHostKey({ request, appId: scope.w.app, deadline });
        const worker = runtime.functionsRouter.nativeWorkers.get(scope.w.app.toLowerCase());
        assert.ok(worker?.origin && Date.now() < deadline);
        return httpExchange(`${worker.origin}${path}`, { method: options.method,
          maxResponseBytes: options.method === 'GET' ? 1024 ** 2 : 65536,
          timeoutMs: Math.min(options.timeoutMs, deadline - Date.now()), headers: { 'x-functions-key': key } });
      },
      async withDocumentDatabase({ deadline, readOnly = true }, read) {
        assert.equal(typeof readOnly, 'boolean');
        const remaining = deadline - Date.now();
        assert.ok(remaining >= 3000, 'Operator SQL deadline exhausted');
        const timeout = Math.min(10000, Math.floor(remaining / 3));
        const pool = new pg.Pool({ ...delegated, database: 'documents', max: 1,
          connectionTimeoutMillis: timeout, statement_timeout: timeout,
          options: `-c default_transaction_read_only=${readOnly ? 'on' : 'off'}` });
        try { const result = await read(pool); assert.ok(Date.now() < deadline); return result; }
        finally { await pool.end(); }
      },
      async readPublicationDiagnostic(options) {
        return this.readWorkerDiagnostic({ ...options, route: 'publication-diagnostic' });
      },
      async readDatabaseDiagnostic(options) {
        return this.readWorkerDiagnostic({ ...options, route: 'database-diagnostic' });
      },
      async readWorkerDatabaseSetting({ deadline }) {
        assert.ok(Date.now() < deadline, 'Worker settings read deadline exhausted');
        const response = await request('POST', `${scope.w.app}/config/appsettings/list?api-version=2024-11-01`, undefined,
          { timeoutMs: Math.min(15000, deadline - Date.now()), maxResponseBytes: 65536 });
        assert.equal(response.status, 200);
        return { database: response.body?.properties?.DB_NAME,
          databaseDiagnosticEnabled: response.body?.properties?.DOCUMENT_DATABASE_DIAGNOSTIC_ENABLED === 'true' };
      },
      async readLandingSource({ path, etag, token, deadline }) {
        assert.ok(path.startsWith(`/landing/${config.tenantId}/${config.allowedPrincipalId}/`));
        assert.ok(!path.includes('?') && !path.includes('#') && !path.includes('..'));
        assert.ok(Date.now() < deadline);
        return httpExchange(`http://127.0.0.1:${blob.address().port}${path}`, {
          method: 'GET', captureBodyHash: true, maxResponseBytes: 10 * 1024 ** 2,
          timeoutMs: Math.min(15000, deadline - Date.now()),
          headers: { host: `${scope.w.service}docs.blob.core.windows.net`, authorization: `Bearer ${token}`,
            'x-ms-version': '2023-11-03', 'if-match': etag },
        });
      },
      async readWorkerInstance({ processingId, deadline }) {
        assert.match(processingId, /^[a-f0-9]{64}$/);
        const key = await readDurableHostKey({ request, appId: scope.w.app, deadline });
        const worker = runtime.functionsRouter.nativeWorkers.get(scope.w.app.toLowerCase());
        assert.ok(worker?.origin && Date.now() < deadline);
        const response = await httpExchange(`${worker.origin}/runtime/webhooks/durabletask/instances/${processingId}?showInput=true`, {
          method: 'GET', timeoutMs: Math.min(15000, deadline - Date.now()), maxResponseBytes: 1024 ** 2,
          headers: { 'x-functions-key': key },
        });
        assert.ok(Date.now() < deadline);
        return verifyDurableInstanceResponse(response);
      },
      async readEventGridDeadLetter(path, { token, ...options }) {
        assert.ok(path === '/event-deadletters' || path.startsWith('/event-deadletters?') || path.startsWith('/event-deadletters/'));
        assert.equal(options.method, 'GET');
        return httpExchange(`http://127.0.0.1:${blob.address().port}${path}`, { ...options,
          headers: { host: `${scope.w.service}docs.blob.core.windows.net`, authorization: `Bearer ${token}`, 'x-ms-version': '2023-11-03' } });
      },
      async readDiagnosticBlob(path, { token, ...options }) {
        assert.match(path, /^\/event-diagnostics\/receipts\/[a-f0-9]{64}\.json$/);
        return httpExchange(`http://127.0.0.1:${blob.address().port}${path}`, { ...options,
          headers: { host: `${scope.w.service}docs.blob.core.windows.net`, authorization: `Bearer ${token}`, 'x-ms-version': '2023-11-03' } });
      },
      async readWorkerDiagnostic({ deadline, route, expectedSecretHash }) {
        const secretProbe = /^key-vault-diagnostic\/(authorized|denied)$/.test(route);
        assert.ok(['publication-diagnostic', 'database-diagnostic'].includes(route) || secretProbe && scope.keyVault);
        if (secretProbe) assert.match(expectedSecretHash ?? '', /^[a-f0-9]{64}$/);
        else assert.equal(expectedSecretHash, undefined);
        assert.ok(Date.now() < deadline, 'Publication diagnostic deadline exhausted');
        const keys = await request('POST', `${scope.w.app}/host/default/listKeys?api-version=2023-12-01`, undefined,
          { timeoutMs: Math.min(30000, deadline - Date.now()), maxResponseBytes: 65536 });
        assert.equal(keys.status, 200);
        const master = keys.body?.masterKey;
        assert.ok(typeof master === 'string' && master.length > 0 && master.length <= 256);
        const worker = runtime.functionsRouter.nativeWorkers.get(scope.w.app.toLowerCase());
        if (!worker?.origin) return { status: 503 };
        assert.ok(Date.now() < deadline, 'Publication diagnostic deadline exhausted');
        return httpExchange(`${worker.origin}/api/${route}`, { method: 'GET',
          timeoutMs: Math.min(15000, deadline - Date.now()), maxResponseBytes: 65536,
          headers: { 'x-functions-key': master, ...(secretProbe ? { 'x-expected-secret-sha256': expectedSecretHash } : {}) } });
      },
      async readLogicalState({ documentId, deadline }) {
        const remaining = deadline - Date.now();
        assert.ok(remaining >= 3000, 'Logical SQL evidence deadline exhausted');
        const timeout = Math.min(10000, Math.floor(remaining / 3));
        const pool = new pg.Pool({ ...delegated, database: 'documents', max: 1,
          connectionTimeoutMillis: timeout, statement_timeout: timeout, options: '-c default_transaction_read_only=on' });
        try { return await readDocumentLogicalState({ pool, documentId }); }
        finally { await pool.end(); }
      },
      async readFailureState({ documentId, deadline }) {
        const remaining = deadline - Date.now();
        assert.ok(remaining >= 3000, 'Failure SQL evidence deadline exhausted');
        const timeout = Math.min(10000, Math.floor(remaining / 3));
        const pool = new pg.Pool({ ...delegated, database: 'documents', max: 1,
          connectionTimeoutMillis: timeout, statement_timeout: timeout, options: '-c default_transaction_read_only=on' });
        try { return await readDocumentFailureState({ pool, documentId, tenantId: config.tenantId }); }
        finally { await pool.end(); }
      },
      async readPublicationState({ upload, deadline }) {
        const remaining = deadline - Date.now();
        assert.ok(remaining >= 3000, 'Publication SQL evidence deadline exhausted');
        const timeout = Math.min(10000, Math.floor(remaining / 3));
        const pool = new pg.Pool({ ...delegated, database: 'documents', max: 1,
          connectionTimeoutMillis: timeout, statement_timeout: timeout, options: '-c default_transaction_read_only=on' });
        try { return await readDocumentPublicationState({ pool, tenantId: config.tenantId, upload }); }
        finally { await pool.end(); }
      },
      async readPublicationFailureAttempts({ documentId, revisionId, deadline, getToken, cache }) {
        const send = createDeadlineRequest({ deadline, getToken,
          send: (path, options) => httpExchange(`http://127.0.0.1:${blob.address().port}${path}`, {
            ...options, headers: { ...options.headers, host: `${scope.w.service}docs.blob.core.windows.net`, 'x-ms-version': '2023-11-03' },
          }) });
        return readDocumentPublicationFailureAttempts({ documentId, revisionId, deadline, request: send, cache });
      },
      async readPublicationFailure({ documentId, revisionId, deadline, getToken }) {
        assert.match(documentId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
        assert.match(revisionId, /^[a-f0-9]{64}$/);
        const send = createDeadlineRequest({ deadline, getToken,
          send: (path, options) => httpExchange(`http://127.0.0.1:${blob.address().port}${path}`, {
            ...options, headers: { ...options.headers, host: `${scope.w.service}docs.blob.core.windows.net`, 'x-ms-version': '2023-11-03' },
          }) });
        const result = await send(`/event-diagnostics/publication-failures/${documentId}/${revisionId}.json`, {
          method: 'GET', maxResponseBytes: 65536 });
        assert.equal(result.status, 200, 'Actual publication failure receipt unavailable');
        return { directlyObserved: true, ...result.body };
      },
      excludedBlobOperations({ getToken, deadline }) {
        return createExcludedBlobOperations({ request: createDeadlineRequest({ deadline, getToken,
          send: (path, options) => httpExchange(`http://127.0.0.1:${blob.address().port}${path}`, {
            ...options, headers: { ...options.headers, host: `${scope.w.service}docs.blob.core.windows.net`,
              'x-ms-version': '2023-11-03' },
          }) }) });
      },
      async readExcludedSource({ blobUrl, documentId, searchToken, deadline }) {
        const key = await readDurableHostKey({ request, appId: scope.w.app, deadline });
        const worker = runtime.functionsRouter.nativeWorkers.get(scope.w.app.toLowerCase());
        assert.ok(worker?.origin);
        const durable = await readDurableSourceAbsence({ blobUrl, deadline,
          request: (path, options) => httpExchange(`${worker.origin}${path}`, {
            ...options, headers: { ...options.headers, 'x-functions-key': key },
          }) });
        const remaining = deadline - Date.now();
        assert.ok(remaining >= 3000, 'Excluded source SQL read reached cleanup reserve');
        const timeout = Math.min(10000, Math.floor(remaining / 3));
        const pool = new pg.Pool({ ...delegated, database: 'documents', max: 1,
          connectionTimeoutMillis: timeout, statement_timeout: timeout, options: '-c default_transaction_read_only=on' });
        let sql;
        try { sql = await readSqlSourceAbsence({ pool, documentId }); }
        finally { await pool.end(); }
        const searchResult = await readSearchSourceAbsence({ documentId, deadline,
          request: (path, options) => httpExchange(`http://127.0.0.1:${search.address().port}${path}`, {
            ...options, headers: { host: `${scope.w.service}-search.search.windows.net`,
              authorization: `Bearer ${searchToken}` },
          }) });
        return { durable, sql, search: searchResult };
      },
      async readDuplicateEvidence(probe, deadline, getStorageToken, searchToken) {
        assert.ok(Date.now() < deadline, 'Duplicate key lookup deadline exhausted');
        const keys = await request('POST', `${scope.w.app}/host/default/listKeys?api-version=2023-12-01`, undefined,
          { timeoutMs: Math.min(30000, deadline - Date.now()), maxResponseBytes: 65536 });
        assert.equal(keys.status, 200);
        const key = keys.body?.systemKeys?.eventgrid_extension;
        assert.ok(typeof key === 'string' && key.length > 0 && key.length <= 256);
        const worker = runtime.functionsRouter.nativeWorkers.get(scope.w.app.toLowerCase());
        assert.ok(worker?.origin);
        assert.match(probe.fileName ?? 'report.txt', /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/);
        const expected = { ...probe, tenantId: config.tenantId,
          blobName: `${config.tenantId}/${config.allowedPrincipalId}/${probe.uploadKey}/${probe.fileName ?? 'report.txt'}`,
          storageResourceId: scope.d.account, storageEndpoint: `https://${scope.w.service}docs.blob.core.windows.net/` };
        return verifyDocumentDuplicateDelivery({ expected, deadline,
          blobRequest: createDeadlineRequest({ deadline, getToken: getStorageToken,
            send: (path, options) => httpExchange(`http://127.0.0.1:${blob.address().port}${path}`, {
              ...options, headers: { ...options.headers, host: `${scope.w.service}docs.blob.core.windows.net`, 'x-ms-version': '2023-11-03' },
            }) }),
          workerRequest: (path, options) => httpExchange(`${worker.origin}${path}`, {
            ...options, headers: { ...options.headers, 'x-functions-key': key },
          }),
          readLogicalState: async state => {
            const remaining = deadline - Date.now();
            assert.ok(remaining >= 3000, 'Duplicate SQL evidence deadline exhausted');
            const timeout = Math.min(10000, Math.floor(remaining / 3));
            const pool = new pg.Pool({ ...delegated, database: 'documents', max: 1,
              connectionTimeoutMillis: timeout, statement_timeout: timeout, options: '-c default_transaction_read_only=on' });
            try { return await readDocumentLogicalState({ pool, documentId: state.documentId }); }
            finally { await pool.end(); }
          },
          readDurableEvidence: state => this.readDurableEvidence(state, deadline),
          readRawSearch: state => verifyDocumentRawSearch({ ...state, expectedText: state.expectedText,
            request: (_path, options) => this.readSearch({ token: searchToken, body: options.body, timeoutMs: options.timeoutMs }) }),
        });
      },
      async readDurableHistory(expected, deadline, retainPrivate) {
        const key = await readDurableHostKey({ request, appId: scope.w.app, deadline });
        const worker = runtime.functionsRouter.nativeWorkers.get(scope.w.app.toLowerCase());
        assert.ok(worker?.origin, 'Native Functions worker unavailable');
        return readDocumentDurableHistory({ expected, deadline, retainPrivate,
          request: (path, options) => httpExchange(`${worker.origin}${path}`, { ...options,
            headers: { ...options.headers, host: `${scope.w.app.split('/').at(-1)}.azurewebsites.net`, 'x-functions-key': key } }) });
      },
      async readDurableEvidence(probe, deadline) {
        // Host-key responses and full Durable inputs stay outside the observer.
        const key = await readDurableHostKey({ request, appId: scope.w.app, deadline });
        const worker = runtime.functionsRouter.nativeWorkers.get(scope.w.app.toLowerCase());
        assert.ok(worker?.origin, 'Native Functions worker unavailable');
        return verifyDocumentDurableEvidence({ deadline, expected: { ...probe, tenantId: config.tenantId,
          storageResourceId: scope.d.account, storageEndpoint: `https://${scope.w.service}docs.blob.core.windows.net` },
        request: (path, options) => httpExchange(`${worker.origin}${path}`, { ...options,
          headers: { ...options.headers, host: `${scope.w.app.split('/').at(-1)}.azurewebsites.net`, 'x-functions-key': key } }) });
      },
      async readEngineEvidence(probe, deadline = Date.now() + 30000) {
        const remaining = deadline - Date.now();
        assert.ok(remaining >= 3000, 'Engine evidence reached the cleanup reserve');
        const timeout = Math.min(10000, Math.floor(remaining / 3));
        const pool = new pg.Pool({ ...delegated, database: 'documents', max: 1,
          connectionTimeoutMillis: timeout, statement_timeout: timeout, options: '-c default_transaction_read_only=on' });
        try { return await verifyDocumentEngineEvidence({ ...probe, tenantId: config.tenantId, pool }); }
        finally { await pool.end(); }
      },
      async readLandingInventory({ getToken, deadline }) {
        return readLandingInventory({ deadline, request: createDeadlineRequest({ deadline, getToken,
          send: (path, options) => httpExchange(`http://127.0.0.1:${blob.address().port}${path}`, { ...options,
            headers: { ...options.headers, host: `${scope.w.service}docs.blob.core.windows.net`,
              'x-ms-version': '2023-11-03' } }) }) });
      },
      async readQuarantine({ documentId, sha256, token }) {
        assert.match(documentId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
        assert.match(sha256, /^[a-f0-9]{64}$/);
        return httpExchange(`http://127.0.0.1:${blob.address().port}/quarantine/${config.tenantId}/${documentId}/${sha256}`,
          { captureBodyHash: true, headers: { host: `${scope.w.service}docs.blob.core.windows.net`,
            authorization: `Bearer ${token}`, 'x-ms-version': '2023-11-03' } });
      },
      async configureWorkloadNetwork() {
        const database = await request('GET', `${scope.p.server}?api-version=2024-08-01`);
        assert.equal(database.status, 200); assert.equal(database.body?.tags?.run, manifest.runId);
        const originsToAllow = [runtime.functionsRouter.nativeWorkers.get(scope.w.app.toLowerCase())?.origin,
          origins.get(scope.i.app.toLowerCase())];
        const worker = await request('GET', `${scope.w.app}?api-version=2024-11-01`);
        assert.equal(worker.status, 200); assert.equal(worker.body?.tags?.run, manifest.runId);
        const addresses = originsToAllow.map(origin => new URL(origin).hostname);
        const workerAddresses = worker.body?.properties?.outboundIpAddresses?.split(',');
        assert.equal(workerAddresses?.length, 1, 'This pilot requires one declared Functions outbound address');
        addresses[0] = workerAddresses[0];
        if (scope.egress) {
          const ip = await request('GET', `${scope.egress.ip}?api-version=2023-09-01`);
          assert.equal(ip.status, 200);
          assert.equal(ip.body?.tags?.run, manifest.runId);
          addresses[1] = ip.body?.properties?.ipAddress;
        }
        assert.ok(addresses.every(address => isIP(address) === 4 && address !== '0.0.0.0'));
        for (const [index, address] of addresses.entries()) {
          const rule = await request('PUT', `${scope.p.workerFirewall(index)}?api-version=2024-08-01`,
            { properties: { startIpAddress: address, endIpAddress: address } });
          assert.ok([200, 201, 202].includes(rule.status));
        }
        return { individualAddressRules: addresses.length };
      },
      async openIngress() {
        assert.ok(!frontDoor, 'The local ingress front door is already open');
        const app = await request('GET', `${scope.i.app}?api-version=2025-01-01`);
        assert.equal(app.status, 200);
        const hostname = app.body?.properties?.configuration?.ingress?.fqdn;
        assert.match(hostname ?? '', /^[a-z0-9.-]+$/);
        const ownedDirectory = resolve(directory, `front-door-${randomBytes(6).toString('hex')}.private`);
        await mkdir(ownedDirectory, { mode: 0o700 }); frontDoorDirectory = ownedDirectory;
        const keyFile = resolve(ownedDirectory, 'key.pem'), certificate = resolve(ownedDirectory, 'cert.pem');
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
          '-subj', '/CN=localhost', '-addext', `subjectAltName=DNS:${hostname},IP:127.0.0.1`,
          '-keyout', keyFile, '-out', certificate], { stdio: 'ignore', timeout: 10000 });
        const ca = await readFile(certificate);
        frontDoor = createTlsServer({ key: await readFile(keyFile), cert: ca }, runtime.containerAppRouter.handler());
        await new Promise((done, fail) => { frontDoor.once('error', fail); frontDoor.listen(0, '127.0.0.1', done); });
        return (path, options = {}) => {
          assert.ok(typeof path === 'string' && path.startsWith('/'));
          return httpExchange(`https://127.0.0.1:${frontDoor.address().port}${path}`,
            { ...options, ca, headers: { ...options.headers, host: hostname } });
        };
      },
      async searchRequest(path, { token, ...options }) {
        assert.ok(typeof path === 'string' && /^\/(indexes|indexers)(\/|\()/.test(path)
          && !path.includes('#') && !path.includes('\\'), 'Expected a Search index or indexer path');
        return httpExchange(`http://127.0.0.1:${search.address().port}${path}`,
          { ...options, headers: { ...options.headers, host: `${scope.w.service}-search.search.windows.net`,
            authorization: `Bearer ${token}` } });
      },
      async readProjection({ documentId, token, deadline }) {
        assert.match(documentId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
        assert.ok(Date.now() < deadline, 'Projection read deadline exhausted');
        return httpExchange(`http://127.0.0.1:${blob.address().port}/clean-projection/${documentId}.json`,
          { timeoutMs: Math.min(15000, deadline - Date.now()), captureBodyHash: true,
            headers: { host: `${scope.w.service}docs.blob.core.windows.net`,
              authorization: `Bearer ${token}`, 'x-ms-version': '2023-11-03' } });
      },
      async readSearch({ token, body, timeoutMs }) {
        return httpExchange(`http://127.0.0.1:${search.address().port}/indexes/documents/docs/search?api-version=2025-09-01`,
          { method: 'POST', body, timeoutMs, headers: { host: `${scope.w.service}-search.search.windows.net`,
            authorization: `Bearer ${token}` } });
      },
      async provisionSearch({ endpoint, storageResourceId, token }) {
        return provisionDocumentSearch({ endpoint, storageResourceId,
          credential: { async getToken() { return { token }; } },
          request: async (url, options) => {
            const parsed = new URL(url);
            assert.equal(parsed.hostname, `${scope.w.service}-search.search.windows.net`);
            const result = await httpExchange(`http://127.0.0.1:${search.address().port}${parsed.pathname}${parsed.search}`,
              { method: options.method, body: JSON.parse(options.body),
                headers: { host: parsed.host, authorization: options.headers.authorization } });
            observe({ surface: 'search-provision', method: options.method, path: parsed.pathname,
              request: JSON.parse(options.body), ...result });
            return { status: result.status, json: async () => result.body };
          } });
      },
      async bootstrapDatabase(outputs) {
        const postgresPool = new pg.Pool({ ...delegated, database: 'postgres' });
        const databasePool = new pg.Pool({ ...delegated, database: 'documents' });
        try {
          await bootstrapDocumentDatabase({ postgresPool, databasePool,
            workerRole: `${scope.w.service}_worker`, workerObjectId: outputs.workerPrincipalId.value,
            ingressRole: `${scope.w.service}_ingress`, ingressObjectId: outputs.ingressPrincipalId.value });
        } finally { await Promise.all([postgresPool.end(), databasePool.end()]); }
      },
      async settle() {
        await runtime.containerAppRouter.lifecycle.settle();
        await runtime.nativeFunctionsLifecycle.settle();
        for (const [id, lifecycle] of [[scope.w.app, runtime.nativeFunctionsLifecycle],
          [scope.c.app, runtime.containerAppRouter.lifecycle], [scope.i.app, runtime.containerAppRouter.lifecycle]]) {
          if (store.resources.has(id.toLowerCase())) assertWorkloadRunning(lifecycle, id);
        }
      },
    };
  } catch (error) {
    try { await dispose(); } catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Native setup and cleanup failed'); }
    throw error;
  }
}
