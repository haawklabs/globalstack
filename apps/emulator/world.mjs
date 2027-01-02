import { canDeferIdentity, episodeIdentity } from './episode-identity.mjs';
import { ResourceStore } from '../../packages/core/src/resource-store.mjs';
import { createDataPlaneContents } from '../../packages/azure-data-plane/src/data-plane-contents.mjs';
import { createStateDirectory } from '../../packages/core/src/state-directory.mjs';
import { parseProviderRoute } from '../../packages/azure-control-plane/src/server-support.mjs';
import { unaddressableGroups } from '../../packages/azure-control-plane/src/state-endpoint.mjs';
import { createArmServer } from '../../packages/azure-control-plane/src/server.mjs';
import { closeLocalRoutes } from './local-routes.mjs';
import { guardRequests } from './request-guard.mjs';
import { explainErrors } from './explain-header.mjs';
import { isSecret, protectLocalKeys } from '../../packages/core/src/local-keys.mjs';
import { createArmAuthorizer } from '../../packages/azure-control-plane/src/arm-authorization.mjs';
import { createActivityLog } from '../../packages/azure-control-plane/src/activity-log.mjs';
import { deploymentRecoverySnapshots } from '../../packages/azure-control-plane/src/deployment-recovery.mjs';
import { createAppConfigurationRouterServer } from '../../packages/azure-data-plane/src/app-configuration-router.mjs';
import { createEdgeRouterServer } from '../../packages/azure-data-plane/src/edge-router.mjs';
import { createBlobStorageServer, createQueueStorageServer, createTableStorageServer } from '../../packages/azure-data-plane/src/storage-router.mjs';
import { createEmulatorRuntime } from '../../packages/azure-data-plane/src/emulator-runtime.mjs';
import { createEventGridRouterServer } from '../../packages/azure-data-plane/src/event-grid-router.mjs';
import { createFunctionsRouterServer } from '../../packages/azure-data-plane/src/functions-router.mjs';
import { createKubernetesRouterServer } from '../../packages/azure-data-plane/src/kubernetes-router.mjs';
import { createKeyVaultRouterServer } from '../../packages/azure-data-plane/src/key-vault-router.mjs';
import { createSearchRouterServer } from '../../packages/azure-data-plane/src/search-router.mjs';
import { createApiManagementRouterServer } from '../../packages/azure-data-plane/src/api-management-router.mjs';
import { createCognitiveServicesRouterServer } from '../../packages/azure-data-plane/src/cognitive-services-router.mjs';
import { createServer } from 'node:http';
import { ensureHostAllowlist, withHostAllowlist } from '../../packages/core/src/host-allowlist.mjs';
import { storageServiceFromHost } from '../../packages/core/src/storage-endpoints.mjs';
import { createFlowRecorder } from '../../packages/azure-data-plane/src/flow-recorder.mjs';
import { createPortalServer } from '../../packages/azure-data-plane/src/portal-router.mjs';
import { createCosmosItemHandler } from '../../packages/azure-data-plane/src/cosmos-item-router.mjs';
import { createAppInsightsServer } from '../../packages/azure-data-plane/src/app-insights-router.mjs';
import { createStaticWebAppsServer } from '../../packages/azure-data-plane/src/static-web-apps-router.mjs';
import { createEntraAuthority, withEntraTrust } from '../../packages/azure-data-plane/src/entra-authority.mjs';
import { createGraphHandler } from '../../packages/azure-data-plane/src/entra-graph.mjs';
import { graphApplicationPermissions } from '../../packages/azure-data-plane/src/entra-directory.mjs';
import { localIdentity, roleChecks } from '../../packages/azure-control-plane/src/server-support.mjs';
import { createComputeControlPlane } from '../../packages/azure-control-plane/src/compute-control-plane.mjs';
import { createImdsHandler, createImdsServer } from '../../packages/azure-data-plane/src/imds-server.mjs';
import { createManagedIdentityService } from '../../packages/azure-data-plane/src/managed-identity-service.mjs';
import { createIotHubRouterServer } from '../../packages/azure-data-plane/src/iot-hub-router.mjs';
import { createIotHubMqttServer } from '../../packages/azure-data-plane/src/iot-hub-mqtt.mjs';
import { join } from 'node:path';
import { databricksResourceAppId, createDatabricksWorkspaceServer, createDatabricksWorkspaceService } from '../../packages/azure-data-plane/src/databricks-workspace.mjs';
import { isDigitalTwinsHost } from '../../packages/azure-data-plane/src/digital-twins-router.mjs';
import { createWorkloadTokenVerifier } from '../../packages/azure-data-plane/src/workload-token-auth.mjs';
import { mayOperate } from '../../packages/azure-data-plane/src/role-access.mjs';
import { createDatabricksRunExecutor } from '../../packages/azure-data-plane/src/databricks-run-executor.mjs';
import { createDefaultWorkloads } from '../../packages/azure-data-plane/src/default-workloads.mjs';
import { dockerWorkloadsEnabled } from '../../packages/azure-data-plane/src/docker-workloads.mjs';
import { configuredHost, endpointDefinition, listenerDefinitions } from './endpoints.mjs';
import { createMessagingEngine } from '../../packages/azure-data-plane/src/messaging-emulators.mjs';

const loopbackHost = host => !host || ['0.0.0.0', '::', '[::]'].includes(host) ? '127.0.0.1' : host;
// Managed identity tokens for VMs (instance metadata) and for the workloads below.
const imdsAudiences = ['https://management.azure.com', 'https://management.azure.com/', 'https://management.core.windows.net/',
  'https://storage.azure.com', 'https://storage.azure.com/', 'https://vault.azure.net', 'https://vault.azure.net/', 'https://database.windows.net/',
  'https://servicebus.azure.net', 'https://servicebus.azure.net/', 'https://eventhubs.azure.net', 'https://cognitiveservices.azure.com',
  'https://cognitiveservices.azure.com/', 'https://search.azure.com', 'https://ossrdbms-aad.database.windows.net', 'https://graph.microsoft.com/'];

const digitalTwinsAudience = 'https://digitaltwins.azure.net';
const digitalTwinsResource = { appId: '5ce79edd-b138-46d3-96c2-59243a64d622', displayName: 'Digital Twins', uris: [digitalTwinsAudience] };
// Tokens for the data planes that check them only with role checks on.
const queryResources = [
  { appId: 'f5c26e74-f226-4ae8-85f0-b4af0080ac9e', displayName: 'Application Insights API', uris: ['https://api.applicationinsights.io'] },
  { appId: 'ca7f3f0b-7d91-482c-8e09-c5d840d0eac5', displayName: 'Log Analytics API', uris: ['https://api.loganalytics.io'] },
  { appId: databricksResourceAppId, displayName: 'AzureDatabricks', uris: [databricksResourceAppId] },
];

function administratorOnly(server, isAdministrator) {
  const [handler] = server.listeners('request');
  server.off('request', handler);
  server.on('request', function checked(req, res) {
    if (isAdministrator(req)) return handler.call(this, req, res);
    const body = JSON.stringify({ error: { code: 'GlobalStackAdministratorOnly', message: 'This service does not check roles, so with GLOBALSTACK_ROLE_CHECKS on it answers only the administrator.' } });
    return void res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), connection: 'close' }).end(body);
  });
}

/** A setting or a state file that keeps a world from starting. The message is written for the person who starts the emulator. */
export class WorldStartError extends Error {}

/**
 * Builds one world: a resource store, the data planes over it, the directory, and the servers that answer for them.
 * Nothing listens yet. What a world needs from outside is meant to come in through `context`. That is not complete: the outbound
 * policy, the local identity, settings the store and the data planes read from `process.env`, and module-level counters, limits
 * and caches belong to the process, so two worlds in one process still share those. Use one process for each world that must be isolated.
 */
export async function createWorld(context = {}, { initial = false } = {}) {
  const { env = {}, grader = null, localRoute = null, entraDomain = 'globalstack.onmicrosoft.com', externalIssuers = [], nativeFunctionsWorkers = [], workloadDirectory = null,
    stateSaveSeconds = 30, stateGenerator = 'globalstack-azure/local', cosmosItems = null, iotHubTls = null, sqlTls = null, redisTls = null, tlsRequested = false, profile = null, gate = null, maxRecordBytes = null,
    tlsListener = () => null, tlsDescription = () => null, started = () => true, replacing } = context;
  let checksRoles;
  try { checksRoles = roleChecks(env); } catch (error) { throw new WorldStartError(error.message, { cause: error }); }
  protectLocalKeys(checksRoles ? localIdentity.clientSecret : null);
  const isAdministrator = req => isSecret(/^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''))?.[1], localIdentity.accessToken);
  const trustFiles = { storage: [], keyVault: [], search: [], cognitive: [], appInsights: null, databricks: [], cosmos: [], ...context.trustFiles };
  const indexing = env.GLOBALSTACK_INDEX_GROUPS ?? 'auto';
  const store = new ResourceStore({ indexGroups: indexing === 'auto' ? 'auto' : indexing === '1', clock: context.clock, random: context.random, maxRecordBytes, issueIdentities: checksRoles });
  const dockerWorkloads = dockerWorkloadsEnabled(env);
  const deferIdentity = canDeferIdentity({ initial, grader, workloads: dockerWorkloads, env });
  const directory = episodeIdentity(() => createEntraAuthority({
    tenantId: localIdentity.tenantId, subscriptionIds: [localIdentity.subscriptionId], tenantDomain: entraDomain,
    publicUrl: env.GLOBALSTACK_ENTRA_PUBLIC_URL ?? null,
    localUser: { userPrincipalName: env.GLOBALSTACK_ENTRA_LOCAL_USER ?? `localdev@${entraDomain}` },
    clients: [{ appId: localIdentity.clientId, objectId: localIdentity.objectId, clientSecret: localIdentity.clientSecret, displayName: 'GlobalStack local identity', graphRoles: graphApplicationPermissions }],
    externalIssuers, interactive: !checksRoles, resources: checksRoles ? queryResources : [], tokenResources: [digitalTwinsResource],
  }));
  const entra = deferIdentity ? null : await directory.get();
  const broker = episodeIdentity(() => createManagedIdentityService({ store, tenantId: localIdentity.tenantId, subscriptionIds: [localIdentity.subscriptionId],
    audiences: checksRoles ? [...imdsAudiences, digitalTwinsAudience, ...queryResources.flatMap(({ uris }) => uris).filter(uri => uri !== databricksResourceAppId)] : imdsAudiences,
    applicationAudiences: checksRoles ? [databricksResourceAppId] : [], tokenLifetimeSeconds: 3600 }));
  const imdsIdentity = deferIdentity ? null : await broker.get();
  // Data planes accept tokens from the local authority only when one of these is set. Role checks add those of managed identities.
  const entraTrust = trusts => checksRoles ? [...withEntraTrust(trusts, entra), imdsIdentity.trust]
    : env.GLOBALSTACK_ENTRA_DATA_PLANE_TRUST === 'true' ? withEntraTrust(trusts, entra) : trusts;
  const storageTokenTrusts = entraTrust(trustFiles.storage);
  const flow = createFlowRecorder();
  const servers = {};
  // Static Web Apps forward /api requests for a linked Function App to the local Functions listener.
  const functionsOrigin = () => servers.functions?.listening ? `http://${loopbackHost(env.GLOBALSTACK_HOST)}:${servers.functions.address().port}` : null;
  const recordConnection = grader?.recordConnection;
  const workloads = createDefaultWorkloads({ store, identityService: imdsIdentity, runtime: () => runtime, directory: workloadDirectory, flow, dockerWorkloads, recordConnection });
  // Microsoft's Service Bus and Event Hubs emulators, started per namespace when one is created. The AMQPS listener signs with the local certificate.
  const messaging = createMessagingEngine({ store, directory: workloadDirectory ? join(workloadDirectory, 'messaging') : null, host: configuredHost('amqps'),
    signingKey: () => tlsListener()?.material.key ?? null, recordConnection });
  const sql = sqlTls && (!profile || profile.listens('sql')) ? await import('../../packages/azure-data-plane/src/azure-sql-gateway.mjs') : null;
  const azureSqlEngines = sql ? new sql.AzureSqlEngines({ directory: workloadDirectory }) : null;
  const sqlActive = () => started() && !replacing?.();
  if (sql) servers.sql = sql.createAzureSqlGateway({ store, engines: azureSqlEngines, tls: sqlTls, accepting: sqlActive, recordConnection,
    trusts: checksRoles ? entraTrust([]) : [...entraTrust([]), imdsIdentity.trust] });
  const redis = redisTls && (!profile || profile.listens('redis'))
    ? (await import('../../packages/azure-data-plane/src/redis-gateway.mjs')).createRedisGateway({ store, directory: workloadDirectory, tls: redisTls, accepting: sqlActive, recordConnection }) : null;
  if (redis) servers.redis = redis.server;
  const runtime = createEmulatorRuntime({ store, nativeFunctionsWorkers, messaging, azureSqlEngines,
    sqlActive, redis, storageTokenTrusts: workloads && !checksRoles ? [...storageTokenTrusts, imdsIdentity.trust] : storageTokenTrusts,
    keyVaultTokenTrusts: entraTrust(trustFiles.keyVault), searchTokenTrusts: entraTrust(trustFiles.search), cognitiveTokenTrusts: entraTrust(trustFiles.cognitive),
    apiManagementOptions: {
      resolveBackend(target) {
        const host = target.hostname;
        const search = /^([a-z0-9-]+)\.search\.windows\.net$/.exec(host);
        const listener = search && runtime.searchRouter.services.has(search[1]) ? servers.search
          : runtime.cognitiveServicesRouter.accounts.has(host) ? servers.cognitive : null;
        if (!listener?.listening) return null;
        // Derive the destination solely from the listener. A path beginning
        // with two slashes must never replace the authority.
        const address = listener.address();
        const ip = address.address === '::' ? '::1' : address.address === '0.0.0.0' ? '127.0.0.1' : address.address;
        const url = new URL(`http://${ip.includes(':') ? '[' + ip + ']' : ip}:${address.port}`);
        url.pathname = target.pathname;
        url.search = target.search;
        return url;
      },
    },
    ...(checksRoles ? { appServiceOptions: { verifyScmBearer: token => isSecret(token, localIdentity.accessToken) } } : {}),
    flow, functionsOrigin, evaluationLimits: Boolean(grader), ...workloads });

  profile?.limitBlob(runtime.storageRouter);

  // Optional persistence: control-plane state is loaded before anything listens and saved while running.
  const reported = new Set();
  let collected = null;
  runtime.deploymentRecovery = deploymentRecoverySnapshots(store);
  runtime.managementEvents = createActivityLog();
  const stateContents = createDataPlaneContents(runtime, { onWarning: message => {
    collected?.push(message);
    if (!reported.has(message)) { reported.add(message); console.error(`State: ${message}`); }
  } });
  const collectWarnings = (into, work) => { collected = into; try { return work(); } finally { collected = null; } };
  // A partial export must never replace the last recoverable file on disk.
  const durableContents = { export() {
    const losses = [];
    const planes = collectWarnings(losses, () => stateContents.export());
    if (losses.length) throw new Error('Incomplete data-plane export. Retaining the previous state file.');
    return planes;
  } };
  const stateDirectory = env.GLOBALSTACK_STATE_DIR
    ? createStateDirectory({ store, contents: durableContents, directory: env.GLOBALSTACK_STATE_DIR, generator: stateGenerator })
    : null;
  // Only the first world reads the state file. A world built by a reset or restore replaces the file instead.
  if (stateDirectory && initial) {
    if (!Number.isFinite(stateSaveSeconds) || stateSaveSeconds < 0) {
      throw new WorldStartError('GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS must be zero or a positive number of seconds.');
    }
    try { await stateDirectory.ensureWritable(); }
    catch (error) {
      throw new WorldStartError(`The state directory ${env.GLOBALSTACK_STATE_DIR} is not writable (${error.code ?? error.message}). `
        + 'Give the user that runs GlobalStack write access to it, or unset GLOBALSTACK_STATE_DIR.', { cause: error });
    }
    try {
      const loaded = await stateDirectory.load();
      if (loaded) {
        // Parents first, so a child finds what it belongs to when the data planes are told about it.
        const restored = [...store.resources.values()].sort((a, b) => a.id.split('/').length - b.id.split('/').length);
        for (const resource of restored) {
          const providerRoute = parseProviderRoute(resource.id);
          if (!providerRoute) continue;
          try { await runtime.syncResource({ store, providerRoute, resourceType: resource.type, resource: structuredClone(resource) }); }
          catch (error) { throw new Error(`Could not restore ${resource.id} in the local runtime`, { cause: error }); }
        }
        const losses = [];
        collectWarnings(losses, () => stateContents.import(loaded.dataPlanes));
        if (losses.length) throw new Error('Incomplete data-plane restore. The previous state file is unchanged.');
        stateDirectory.markSaved();
        for (const warning of unaddressableGroups(store)) console.error(`State: ${warning}`);
      }
    } catch (error) {
      throw new WorldStartError(`Could not load ${stateDirectory.file}: ${error.message}`, { cause: error });
    }
  }
  const startSaving = () => stateDirectory?.start(stateSaveSeconds, error => console.error(`Could not save ${stateDirectory.file}: ${error.message}`));
  // A world that is still being filled must not reach the file.
  if (initial) startSaving();

  const listening = () => Object.fromEntries(listenerDefinitions.filter(({ name }) => servers[name]?.listening)
    .map(({ name, scheme = 'http' }) => [name, { port: servers[name].address().port, scheme }]));
  const compute = createComputeControlPlane({ store, runtime: runtime.computeRuntime });
  const authorization = checksRoles ? { trusts: [entra.trust, imdsIdentity.trust], publicToken: null, signIn: entra.handler(),
    administrator: { objectId: localIdentity.objectId, clientId: localIdentity.clientId } } : null;
  const verifyTwinToken = createWorkloadTokenVerifier({ trusts: entraTrust([]), audiences: [digitalTwinsAudience, digitalTwinsAudience + '/'] });
  const digitalTwins = runtime.digitalTwinsRouter.handler({ async authorize(req, instance, parts, localAuth) {
    if (!checksRoles && !localAuth(req)) return null;
    const principal = await verifyTwinToken({ authorization: req.headers.authorization, subscription: instance.id?.split('/')[2] });
    if (!principal) return { status: 401, code: 'Unauthorized', message: 'The access token is invalid or missing.' };
    const collection = parts[0] === 'digitaltwins' && parts[2] === 'relationships' ? 'digitaltwins/relationships' : parts[0];
    const verb = req.method === 'GET' ? 'read' : req.method === 'DELETE' ? 'delete' : 'write';
    const operation = collection === 'query' ? 'twins.query' : `twins.${collection}.${verb}`;
    if (!checksRoles || mayOperate({ store, principal, scope: instance.id, operations: [operation] })) return null;
    return { status: 403, code: 'Forbidden', message: 'The caller lacks permission for this Digital Twins operation.' };
  } });
  servers.arm = createArmServer({
    store,
    evaluationMode: Boolean(grader),
    compute,
    containerGroupRuntime: runtime.containerGroupRuntime,
    // A request that outlives its world must not start anything in the runtime that was disposed under it.
    onResourcePut: args => (disposed ? undefined : runtime.syncResource(args)),
    onResourceDelete: workloads ? async args => {
      const cleanup = runtime.unsyncResource(args);
      const id = args.resource?.id?.toLowerCase();
      // Stop and restart use this callback while the app is still deployed.
      if (id && (args.replacingState || !store.resources.has(id))) await workloads.removeSchedulerResource(id);
      if (/^Microsoft\.(Authorization\/roleAssignments|ManagedIdentity\/userAssignedIdentities)$/i.test(args.resourceType)) {
        await workloads.recheckSchedulerAccess();
      }
      return cleanup;
    } : runtime.unsyncResource,
    onRedisKeyChange: redis?.refresh,
    stateContents,
    localRoute,
    flow,
    workflowRunner: runtime.workflowRunner,
    dataFactoryRunner: runtime.dataFactoryRunner,
    migrationRunner: runtime.migrationRunner,
    metricStore: runtime.metricStore,
    kubernetesRouter: runtime.kubernetesRouter,
    functionsRouter: runtime.functionsRouter,
    appServiceRouter: runtime.appServiceRouter,
    searchRouter: runtime.searchRouter,
    keyVaultRouter: runtime.keyVaultRouter,
    endpoints: listening,
    messaging: async req => localRoutesClosed && await localRouteRefusal(req) ? null : messaging.describe(),
    tls: () => tlsDescription(),
    started,
    tlsCertificate: () => tlsListener()?.material.cert ?? null,
    profile,
    // Asked before the other two, so it also decides which of their hosts are served. No profile serves a registry.
    registryHostHandler: req => (profile ? profile.refusedHost(req, runtime.storageRouter.endpointSuffix) : runtime.registry.handler(req)),
    storageHostHandler: req => runtime.storageRouter.suffixHostHandler(req),
    keyVaultHostHandler: req => runtime.keyVaultRouter.loopbackHostHandler(req),
    digitalTwinsHostHandler: req => isDigitalTwinsHost(req.headers.host) ? digitalTwins : null,
    recordDeploymentBodies: Boolean(grader),
    authorization,
    activityLog: runtime.managementEvents,
  });
  servers.blob = createBlobStorageServer(runtime.storageRouter);
  servers.queue = createQueueStorageServer(runtime.storageRouter);
  servers.table = createTableStorageServer(runtime.storageRouter);
  servers.keyVault = createKeyVaultRouterServer(runtime.keyVaultRouter);
  servers.edge = createEdgeRouterServer(runtime.edgeRouter);
  servers.appConfiguration = createAppConfigurationRouterServer(runtime.appConfigurationRouter);
  servers.eventGrid = createEventGridRouterServer(runtime.eventGridRouter);
  servers.functions = createFunctionsRouterServer(runtime.functionsRouter);
  servers.kubernetes = createKubernetesRouterServer(runtime.kubernetesRouter);
  servers.search = createSearchRouterServer(runtime.searchRouter);
  servers.apiManagement = createApiManagementRouterServer(runtime.apiManagementRouter);
  servers.cognitive = createCognitiveServicesRouterServer(runtime.cognitiveServicesRouter);
  // Read-only local portal: resources, deployments, activity and live data-plane flow.
  // Explanations would help an agent under evaluation, so it gets neither the page nor the header.
  const explained = !grader && !profile;
  servers.portal = createPortalServer({ store, activityLogStore: runtime.activityLogStore, flow, explained });
  // Application Insights ingestion plus App Insights and Log Analytics query APIs on one listener.
  servers.appInsights = createAppInsightsServer({ store: runtime.appInsightsStore, trusts: trustFiles.appInsights || checksRoles ? entraTrust(trustFiles.appInsights) : null, resourceStore: store });
  servers.staticWebApps = createStaticWebAppsServer(runtime.staticWebAppsRouter);
  servers.entra = createServer(entra ? entra.handler() : directory.handler(authority => authority.handler()));
  const graph = authority => createGraphHandler({ authority, publicUrl: env.GLOBALSTACK_GRAPH_PUBLIC_URL ?? null, userChanges: !checksRoles });
  servers.graph = createServer(entra ? graph(entra) : directory.handler(graph));
  // Instance metadata for VMs. 169.254.169.254 cannot be bound locally, so VM containers get
  // AZURE_POD_IDENTITY_AUTHORITY_HOST and GLOBALSTACK_IMDS_ENDPOINT pointing at host.docker.internal on this port.
  const imds = identity => ({ compute, identity, callerFor: address => runtime.computeRuntime?.callerFor(address) ?? null,
    ...(checksRoles ? { headerAllowed: isAdministrator } : {}) });
  servers.imds = imdsIdentity ? createImdsServer(imds(imdsIdentity)) : createServer(broker.handler(identity => createImdsHandler(imds(identity))));
  // Names clients use that the default check does not know: the public URLs set for the directory, and the name VM containers are given.
  const publicHost = url => (URL.canParse(url ?? '') ? new URL(url).host : null);
  ensureHostAllowlist(servers.entra, { allowedHosts: [publicHost(env.GLOBALSTACK_ENTRA_PUBLIC_URL)] });
  ensureHostAllowlist(servers.graph, { allowedHosts: [publicHost(env.GLOBALSTACK_GRAPH_PUBLIC_URL)] });
  ensureHostAllowlist(servers.imds, { allowedHosts: [env.GLOBALSTACK_IMDS_HOST, 'host.docker.internal'] });
  servers.iotHub = createIotHubRouterServer(runtime.iotHubRouter);
  // Databricks workspace REST API, routed by the workspaceUrl host of ARM-deployed workspaces.
  const databricks = createDatabricksWorkspaceService({ store, trusts: checksRoles ? entraTrust(trustFiles.databricks) : trustFiles.databricks,
    runTask: createDatabricksRunExecutor({ image: env.GLOBALSTACK_DATABRICKS_SPARK_IMAGE || undefined }) });
  servers.databricks = createDatabricksWorkspaceServer(databricks);
  // Cosmos SQL items need a PostgreSQL backend, so the data plane starts only when one is configured.
  if (cosmosItems) servers.cosmos = createServer(withHostAllowlist(createCosmosItemHandler({ resourceStore: store, itemStore: cosmosItems, trusts: entraTrust(trustFiles.cosmos) })));
  // Container Apps ingress, routed by the app's ingress FQDN. Apps run only with Docker workloads, so it opens only then.
  if (workloads) servers.containerApps = createServer(withHostAllowlist(runtime.containerAppRouter.handler(), { allowedHosts: ['.globalstack.local'] }));
  // Device MQTT (and MQTT over WebSockets) on one TLS listener. GLOBALSTACK_IOTHUB_MQTT_PORT=off disables it.
  if (iotHubTls) servers.iotHubMqtt = createIotHubMqttServer({ router: runtime.iotHubRouter, tls: iotHubTls, recordConnection });
  // AMQP over TLS by Azure host name needs the local certificate, so it opens only with the HTTPS listener. GLOBALSTACK_AMQPS_PORT=off turns it off.
  if (messaging.amqpsServer && tlsRequested && env[endpointDefinition('amqps').env] !== 'off') servers.amqps = messaging.amqpsServer;
  if (profile) for (const name of Object.keys(servers)) if (!profile.listens(name)) delete servers[name];
  // Asks the same functions in the same order as the management server does, so that it names the listener whose handler answers.
  const hostedListener = req => {
    if (runtime.registry.handler(req)) return null;
    const service = runtime.keyVaultRouter.loopbackHostHandler(req) ? 'keyVault' : storageServiceFromHost(req.headers.host, runtime.storageRouter.endpointSuffix);
    if (['keyVault', 'blob', 'queue', 'table', 'file', 'dfs'].includes(service)) return service;
    return !profile && isDigitalTwinsHost(req.headers.host) ? 'digitalTwins' : null;
  };
  // These answer without checking who asks.
  if (checksRoles) for (const name of ['portal', 'appConfiguration', 'iotHub']) if (servers[name]) administratorOnly(servers[name], isAdministrator);
  const authorizer = checksRoles ? createArmAuthorizer({ store, ...authorization, localToken: localIdentity.accessToken, subscriptionId: () => localIdentity.subscriptionId }) : null;
  const localRoutesClosed = checksRoles || Boolean(grader && !grader.agentAdmin);
  async function localRouteRefusal(req) {
    if (grader?.authorized(req)) {
      // The handlers know the local token only.
      req.headers.authorization = `Bearer ${localIdentity.accessToken}`;
      return null;
    }
    // Without role checks the agent signs in as the local identity, so its token does not make it the administrator.
    if (!authorizer) return [403, 'AdministrativeRouteDisabled', 'This administrative route is disabled on this instance.'];
    const caller = await authorizer.caller(req);
    if (!caller) return [401, 'InvalidAuthenticationToken', 'The access token is invalid.'];
    return caller.owner ? null : [403, 'GlobalStackAdministratorOnly', 'With GLOBALSTACK_ROLE_CHECKS on, this route answers only the administrator.'];
  }
  for (const [name, server] of Object.entries(servers)) {
    // A listener that brings no Host and Origin check of its own gets the default one.
    ensureHostAllowlist(server);
    if (localRoutesClosed) closeLocalRoutes(name, server, localRouteRefusal);
    guardRequests(server, gate, { listener: name, rethrow: Boolean(grader), replacing });
    if (explained) explainErrors(server, () => servers.portal.listening && `http://${loopbackHost(configuredHost('portal', env))}:${servers.portal.address().port}/explain`);
    if (grader && (name === 'amqps' || name === 'iotHubMqtt')) {
      const [handshake] = server.listeners('connection');
      server.off('connection', handshake);
      server.on('connection', socket => {
        if (grader.allowConnection()) handshake.call(server, socket);
        else socket.destroy();
      });
    } else if (name !== 'redis' && name !== 'sql') grader?.instrument(name, server, name === 'arm' ? hostedListener : undefined);
    gate?.track(server);
  }

  let disposed = false;
  async function dispose() {
    if (disposed) return;
    disposed = true;
    try {
      if (deferIdentity) await Promise.all([broker.dispose(), directory.dispose()]);
      else imdsIdentity.dispose();
      await databricks.dispose();
    } finally {
      try { await runtime.dispose?.(); }
      finally { await workloads?.disposeSchedulers(); }
    }
    if (entra) entra.dispose();
  }
  return { store, runtime, directory: checksRoles || !grader ? entra.directory : null, stateContents, stateDirectory, startSaving, collectWarnings, servers, tlsServer: null, sockets: new Set(), dispose };
}
