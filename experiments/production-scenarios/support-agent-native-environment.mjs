import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { ResourceStore } from '../../packages/core/src/resource-store.mjs';
import { createArmServer } from '../../packages/azure-control-plane/src/server.mjs';
import { createEmulatorRuntime } from '../../packages/azure-data-plane/src/emulator-runtime.mjs';
import { createManagedIdentityService } from '../../packages/azure-data-plane/src/managed-identity-service.mjs';
import { createDockerContainerAppProvisioner } from '../../packages/azure-data-plane/src/docker-container-app-provisioner.mjs';
import { createNativeContainerAppPlatform } from '../../packages/azure-data-plane/src/native-container-app-platform.mjs';
import { createDockerFunctionsProvisioner } from '../../packages/azure-data-plane/src/docker-functions-provisioner.mjs';
import { createNativeFunctionsPlatform } from '../../packages/azure-data-plane/src/native-functions-platform.mjs';
import { createCosmosItemHandler } from '../../packages/azure-data-plane/src/cosmos-item-router.mjs';
import { createCosmosItemStore } from '../../packages/azure-data-plane/src/cosmos-item-store.mjs';
import { createFlowRecorder } from '../../packages/azure-data-plane/src/flow-recorder.mjs';
import { createPortalServer } from '../../packages/azure-data-plane/src/portal-router.mjs';
import { AzureSqlEngines, createAzureSqlGateway } from '../../packages/azure-data-plane/src/azure-sql-gateway.mjs';
import { microsoftEulas, requireMicrosoftEula } from '../../packages/azure-data-plane/src/microsoft-eula.mjs';
import { createServiceBusAmqpGateway } from '../../packages/azure-data-plane/src/service-bus-amqp-gateway.mjs';
import { createServiceBusSessionStore } from '../../packages/azure-data-plane/src/service-bus-sessions.mjs';
import { createDurableTaskSchedulerBackend } from '../../packages/azure-data-plane/src/durable-task-scheduler.mjs';
import { createAppInsightsHandler } from '../../packages/azure-data-plane/src/app-insights-router.mjs';
import { probePublicDataPlanes } from './public-data-plane-probe.mjs';

// The scenarios keep the development-host disk floor.
process.env.GLOBALSTACK_MIN_FREE_DISK_GIB ??= '40';

const listen = server => new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', () => done(server.address().port)); });
const lower = value => String(value ?? '').toLowerCase();

// Local GlobalStack stack for scenario 3: the same compiled templates and images as on Azure; only transport
// (ports, CA, mirrored Entra keys) is adapted. Workload tokens for the API audience carry the Entra issuer, the
// tenant token endpoint serves the on-behalf-of grant, Azure SQL runs behind the Entra-only TDS gateway, Service Bus
// session queues run in the session store behind the AMQP gateway, and the orchestrator uses the Durable Task
// Scheduler emulator. callerTrust: { tenantId, jwks, audience, approvalApp } for test-tenant user tokens.
export async function createSupportNativeEnvironment({ tenantId, subscriptionId = '00000000-0000-0000-0000-000000000000', directory, images,
  callerTrust, modelsUrl, observe = () => {} }) {
  requireMicrosoftEula([microsoftEulas.sqlServer]);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const store = new ResourceStore();
  const entraIssuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
  // Filled once the approval identity exists: the approval app registration trusts it as a federated credential.
  const federatedCredentials = [];
  const identity = await createManagedIdentityService({ store, tenantId, subscriptionIds: [subscriptionId], tokenLifetimeSeconds: 900,
    audiences: ['https://storage.azure.com', 'https://cognitiveservices.azure.com', 'https://cosmos.azure.com', 'https://vault.azure.net', 'https://database.windows.net',
      'https://servicebus.azure.net', 'https://durabletask.io', 'https://api.loganalytics.io', 'https://monitor.azure.com', 'https://management.azure.com', 'api://AzureADTokenExchange'].flatMap(item => [item, `${item}/`])
      .filter(item => item !== 'api://AzureADTokenExchange/'),
    applicationAudiences: [callerTrust.audience], applicationIssuer: entraIssuer, federatedCredentials,
    delegatedTrusts: [{ issuer: entraIssuer, jwks: callerTrust.jwks, audiences: [callerTrust.approvalApp] }] });
  const entraKeys = [...callerTrust.jwks.keys, ...identity.trust.jwks.keys];
  const entraTrust = { issuer: entraIssuer, tenantId, subscriptionIds: [subscriptionId], jwks: identity.trust.jwks, configurationIssuer: entraIssuer };
  const servers = [], ports = {}, flow = createFlowRecorder();
  const sqlEngines = new AzureSqlEngines();
  const sessions = createServiceBusSessionStore();
  const schedulers = new Map();
  let runtime, database, pool;
  const dispose = async () => {
    const failures = [];
    try { await runtime?.dispose(); } catch (error) { failures.push(error); }
    for (const backend of schedulers.values()) try { await (await backend).dispose(); } catch (error) { failures.push(error); }
    try { await sqlEngines.dispose?.(); } catch (error) { failures.push(error); }
    try { identity.dispose(); } catch (error) { failures.push(error); }
    for (const server of servers) if (server.listening) { server.closeAllConnections(); await new Promise(done => server.close(done)); }
    try { await pool?.end(); } catch (error) { failures.push(error); }
    if (database) try { execFileSync('docker', ['rm', '-f', database], { stdio: 'ignore', timeout: 30000 }); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Support native environment cleanup incomplete');
  };
  try {
    database = `gs-support-cosmos-${randomBytes(4).toString('hex')}`;
    const password = randomBytes(24).toString('hex');
    execFileSync('docker', ['run', '-d', '--rm', '--name', database, '--label', 'globalstack.experiment=support-agent', '--memory', '512m',
      '--tmpfs', '/var/lib/postgresql/data:rw,size=268435456', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_USER=cosmos',
      '-e', 'POSTGRES_DB=cosmos', 'postgres:16-alpine'], { env: { ...process.env, POSTGRES_PASSWORD: password }, stdio: 'ignore', timeout: 60000 });
    const port = Number(JSON.parse(execFileSync('docker', ['inspect', database], { encoding: 'utf8' }))[0].NetworkSettings.Ports['5432/tcp'][0].HostPort);
    pool = new pg.Pool({ host: '127.0.0.1', port, user: 'cosmos', password, database: 'cosmos', max: 8 });
    const itemStore = createCosmosItemStore({ pool });
    for (let attempt = 0; ; attempt++) {
      try { await itemStore.initialize(); break; } catch (error) { if (attempt > 60) throw error; await new Promise(done => setTimeout(done, 500)); }
    }
    const cosmosHandler = createCosmosItemHandler({ resourceStore: store, itemStore, trusts: [identity.trust] });
    const cognitive = () => runtime.cognitiveServicesRouter.handler();
    const insights = () => createAppInsightsHandler({ store: runtime.appInsightsStore, trusts: [identity.trust], resourceStore: store });
    const sqlEndpoint = { setting: 'SQL_SERVER', hostPattern: /^[a-z0-9-]+\.database\.windows\.net$/,
      start: async ({ tls, host, caller }) => {
        const server = createAzureSqlGateway({ store, engines: sqlEngines, tls, trust: identity.trust, azureServices: true, caller, observe: event => observe({ surface: 'azure-sql', ...event }) });
        await new Promise((done, fail) => { server.once('error', fail); server.listen(1433, host, done); });
        return { dispose: () => new Promise(done => { server.closeAllConnections(); server.close(done); }) };
      } };
    const namespaceFor = hostname => [...store.resources.values()].find(item => lower(item.type) === 'microsoft.servicebus/namespaces' && `${lower(item.name)}.servicebus.windows.net` === lower(hostname))?.id;
    const unsupportedSend = async () => { throw new Error('Only session-enabled queues are served locally'); };
    const busEndpoint = { setting: 'SERVICE_BUS_NAMESPACE', hostPattern: /^[a-z0-9-]+\.servicebus\.windows\.net$/,
      start: async ({ hostname, tls, host, caller }) => createServiceBusAmqpGateway({ store, trusts: [identity.trust], namespaceId: namespaceFor(hostname), tls, host, port: 5671, caller,
        send: unsupportedSend, validateQueue: () => false, sessions, observe: event => observe({ surface: 'service-bus', ...event }) }) };
    const serviceEndpoints = [
      { setting: 'OPENAI_ENDPOINT', surface: 'openai', hostPattern: /^[a-z0-9-]+\.openai\.azure\.com$/, handler: cognitive },
      { setting: 'CONTENT_SAFETY_ENDPOINT', surface: 'content-safety', hostPattern: /^[a-z0-9-]+\.cognitiveservices\.azure\.com$/, handler: cognitive },
      { setting: 'COSMOS_ENDPOINT', surface: 'cosmos', hostPattern: /^[a-z0-9-]+\.documents\.azure\.com$/, handler: () => cosmosHandler },
      { setting: 'KEY_VAULT_URI', surface: 'key-vault', hostPattern: /^[a-z0-9-]+\.vault\.azure\.net$/, handler: () => runtime.keyVaultRouter.handler() },
      { setting: 'LOG_ANALYTICS_ENDPOINT', surface: 'log-analytics', hostPattern: /^api\.loganalytics\.io$/, handler: insights },
      // The agent reaches the MCP server on its Function app host; the Functions router applies Easy Auth.
      { setting: 'MCP_URL', surface: 'functions-mcp', hostPattern: /^[a-z0-9-]+\.azurewebsites\.net$/, handler: () => runtime.functionsRouter.handler() },
      // The approval app calls the orders app on its Container Apps environment domain.
      { setting: 'ORDERS_URL', surface: 'container-app', hostPattern: /^[a-z0-9-]+\.[a-z0-9-]+\.globalstack\.local$/, handler: () => runtime.containerAppRouter.handler() },
    ];
    const appPlatform = createNativeContainerAppPlatform({ identityService: identity, store, storageRouter: () => runtime.storageRouter, searchRouter: () => runtime.searchRouter,
      serviceEndpoints, tcpEndpoints: [sqlEndpoint, busEndpoint], entraJwks: { tenantId, keys: entraKeys }, entraTokenHandler: identity.tokenEndpointHandler,
      appInsightsHandler: insights, flow, observe });
    const functionsPlatform = createNativeFunctionsPlatform({ identityService: identity, store, storageRouter: () => runtime.storageRouter,
      containerAppRouter: () => runtime.containerAppRouter, keyVaultRouter: () => runtime.keyVaultRouter, containerAppEndpoints: ['AGENT_URL', 'ORDERS_URL'],
      serviceEndpoints: serviceEndpoints.filter(item => item.setting === 'COSMOS_ENDPOINT'), tcpEndpoints: [sqlEndpoint],
      serviceBusEndpoints: ['TICKETS__fullyQualifiedNamespace', 'APPROVALS__fullyQualifiedNamespace'],
      serviceBusBackend: async () => ({ send: unsupportedSend, validateQueue: () => false, sessions }),
      durableTaskSchedulerEndpoints: ['DURABLE_TASK_SCHEDULER_CONNECTION_STRING'],
      durableTaskSchedulerBackend: async ({ schedulerId, taskHubs }) => {
        if (!schedulers.has(schedulerId)) schedulers.set(schedulerId, createDurableTaskSchedulerBackend({ taskHubs, directory, timeoutMs: 300000 }));
        return schedulers.get(schedulerId);
      },
      appInsightsHandler: insights, flow, observe });
    runtime = createEmulatorRuntime({ store, flow, localModelsUrl: modelsUrl, storageTokenTrusts: [identity.trust], cognitiveTokenTrusts: [identity.trust],
      keyVaultTokenTrusts: [identity.trust], containerAppTokenTrusts: [identity.trust], functionsTokenTrusts: [entraTrust], azureSqlEngines: sqlEngines, localModelTimeoutMs: 230000,
      nativeContainerAppProvisioner: input => createDockerContainerAppProvisioner({ images, directory: resolve(directory, 'container-apps.private'), preparePlatform: appPlatform })(input),
      nativeFunctionsProvisioner: input => createDockerFunctionsProvisioner({ images, directory: resolve(directory, 'functions.private'), preparePlatform: functionsPlatform, startupTimeoutMs: 180000 })(input) });
    const arm = createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource, functionsRouter: runtime.functionsRouter });
    const containerApps = createServer(runtime.containerAppRouter.handler());
    const functions = createServer(runtime.functionsRouter.handler());
    const portal = createPortalServer({ store, activityLogStore: runtime.activityLogStore, flow });
    for (const [name, server] of Object.entries({ arm, containerApps, functions, portal })) { servers.push(server); ports[name] = await listen(server); }
    observe({ surface: 'native-setup', stage: 'ready', ports });
    const publicDataPlaneProbe = () => probePublicDataPlanes({ store, identity, sqlEngines, cosmosHandler, keyVaultHandler: runtime.keyVaultRouter.handler(),
      directory, subscriptionId, tenantId });
    return { store, runtime, identity, ports, flow, federatedCredentials, sqlEngines, publicDataPlaneProbe, dispose };
  } catch (error) {
    try { await dispose(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'Support environment setup failed'); }
    throw error;
  }
}
