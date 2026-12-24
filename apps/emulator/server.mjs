import { canDeferIdentity, episodeIdentity } from './episode-identity.mjs';
import { runtimeSnapshots } from './runtime-snapshots.mjs';
import { readFile, writeFile } from 'node:fs/promises';
import { ResourceStore } from '../../packages/core/src/resource-store.mjs';
import { createDataPlaneContents } from '../../packages/azure-data-plane/src/data-plane-contents.mjs';
import { ensureLocalCertificate } from '../../packages/core/src/local-certificate.mjs';
import { createStateDirectory } from '../../packages/core/src/state-directory.mjs';
import { parseProviderRoute } from '../../packages/azure-control-plane/src/server-support.mjs';
import { createArmServer } from '../../packages/azure-control-plane/src/server.mjs';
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
import { createServer, Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { attachAzureProxy, proxyTrustBundle } from './azure-proxy.mjs';
import { withHostAllowlist } from '../../packages/core/src/host-allowlist.mjs';
import { createFlowRecorder } from '../../packages/azure-data-plane/src/flow-recorder.mjs';
import { createPortalServer } from '../../packages/azure-data-plane/src/portal-router.mjs';
import pg from 'pg';
import { createCosmosItemHandler } from '../../packages/azure-data-plane/src/cosmos-item-router.mjs';
import { createCosmosItemStore } from '../../packages/azure-data-plane/src/cosmos-item-store.mjs';
import { createAppInsightsServer } from '../../packages/azure-data-plane/src/app-insights-router.mjs';
import { createStaticWebAppsServer } from '../../packages/azure-data-plane/src/static-web-apps-router.mjs';
import { createEntraAuthority, withEntraTrust } from '../../packages/azure-data-plane/src/entra-authority.mjs';
import { createGraphHandler } from '../../packages/azure-data-plane/src/entra-graph.mjs';
import { graphApplicationPermissions } from '../../packages/azure-data-plane/src/entra-directory.mjs';
import { localIdentity } from '../../packages/azure-control-plane/src/server-support.mjs';
import { createComputeControlPlane } from '../../packages/azure-control-plane/src/compute-control-plane.mjs';
import { createImdsHandler, createImdsServer } from '../../packages/azure-data-plane/src/imds-server.mjs';
import { createManagedIdentityService } from '../../packages/azure-data-plane/src/managed-identity-service.mjs';
import { createIotHubRouterServer } from '../../packages/azure-data-plane/src/iot-hub-router.mjs';
import { createIotHubMqttServer, generateLocalCertificate } from '../../packages/azure-data-plane/src/iot-hub-mqtt.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { createDatabricksWorkspaceServer, createDatabricksWorkspaceService } from '../../packages/azure-data-plane/src/databricks-workspace.mjs';
import { createDatabricksRunExecutor } from '../../packages/azure-data-plane/src/databricks-run-executor.mjs';
import { createDefaultWorkloads } from '../../packages/azure-data-plane/src/default-workloads.mjs';
import { dockerWorkloadsEnabled, minimumFreeDiskBytes } from '../../packages/azure-data-plane/src/docker-workloads.mjs';
import { configuredHost, configuredPort, endpointDefinition, endpointDefinitions } from './endpoints.mjs';
import { installCrashRecord } from './crash.mjs';
import { createGrader, graderSettings } from './grader.mjs';
import { replaceState } from '../../packages/azure-control-plane/src/state-endpoint.mjs';
import { serializeState } from '../../packages/core/src/state-format.mjs';
import { exportPolicyState, importPolicyState } from '../../packages/azure-control-plane/src/azure-policy.mjs';
import { deserialize, serialize } from 'node:v8';
import { globalstackVersion } from '../../packages/core/src/version.mjs';
import { createOutboundPolicy, outboundSettings, setOutboundPolicy } from '../../packages/azure-data-plane/src/outbound-policy.mjs';
import { createMessagingEngine } from '../../packages/azure-data-plane/src/messaging-emulators.mjs';

let graderConfig = null;
try { graderConfig = graderSettings(); } catch (error) { console.error(error.message); process.exit(1); }

// Ports stay the same from one world to the next, also when the first one asked for a free port.
const bound = new Map();
// Calls to destinations that deployed resources name go through this policy. Destinations named by settings do not.
let outboundPolicy = null;
try {
  outboundPolicy = createOutboundPolicy({ ...outboundSettings(),
    graderPorts: () => (graderConfig ? [bound.get('grader') ?? configuredPort('grader')].filter(port => port > 0) : []),
    ownPorts: () => [...bound.values()] });
} catch (error) { console.error(error.message); process.exit(1); }
setOutboundPolicy(outboundPolicy);

// Settings and files are read once. Everything the emulator holds while it runs lives in a "world" built from them:
// the resource store, the data planes, the directory, and the servers that answer for them. A grader reset disconnects the
// world's clients, disposes it and builds a new one the way a start does, so no state has to be cleared piece by piece.
const jsonFile = async name => (process.env[name] ? JSON.parse(await readFile(process.env[name], 'utf8')) : null);
const entraDomain = process.env.GLOBALSTACK_ENTRA_TENANT_DOMAIN ?? 'globalstack.onmicrosoft.com';
// External federated issuers come from a JSON file of [{ issuer, jwks }].
const externalIssuers = await jsonFile('GLOBALSTACK_ENTRA_EXTERNAL_ISSUERS_FILE') ?? [];
const nativeFunctionsWorkers = await jsonFile('GLOBALSTACK_FUNCTIONS_WORKERS_FILE') ?? [];
const trustFiles = {
  storage: await jsonFile('GLOBALSTACK_STORAGE_TOKEN_TRUSTS_FILE') ?? [],
  keyVault: await jsonFile('GLOBALSTACK_KEY_VAULT_TOKEN_TRUSTS_FILE') ?? [],
  search: await jsonFile('GLOBALSTACK_SEARCH_TOKEN_TRUSTS_FILE') ?? [],
  cognitive: await jsonFile('GLOBALSTACK_COGNITIVE_TOKEN_TRUSTS_FILE') ?? [],
  appInsights: await jsonFile('GLOBALSTACK_APP_INSIGHTS_TOKEN_TRUSTS_FILE'),
  databricks: await jsonFile('GLOBALSTACK_DATABRICKS_TOKEN_TRUSTS_FILE') ?? [],
  cosmos: process.env.GLOBALSTACK_COSMOS_POSTGRES_URL ? await jsonFile('GLOBALSTACK_COSMOS_TOKEN_TRUSTS_FILE') ?? [] : [],
};
const loopbackHost = host => !host || ['0.0.0.0', '::', '[::]'].includes(host) ? '127.0.0.1' : host;
// Managed identity tokens for VMs (instance metadata) and for the workloads below.
const imdsAudiences = ['https://management.azure.com', 'https://management.azure.com/', 'https://management.core.windows.net/',
  'https://storage.azure.com', 'https://storage.azure.com/', 'https://vault.azure.net', 'https://vault.azure.net/', 'https://database.windows.net/',
  'https://servicebus.azure.net', 'https://servicebus.azure.net/', 'https://eventhubs.azure.net', 'https://cognitiveservices.azure.com',
  'https://cognitiveservices.azure.com/', 'https://search.azure.com', 'https://ossrdbms-aad.database.windows.net', 'https://graph.microsoft.com/'];
// With Docker workloads enabled, apps that name a local container image run, and storage accepts their identity tokens.
if (dockerWorkloadsEnabled()) {
  try { minimumFreeDiskBytes(); } catch (error) { console.error(error.message); process.exit(1); }
}
const workloadDirectory = dockerWorkloadsEnabled() ? await mkdtemp(join(tmpdir(), 'globalstack-workloads-')) : null;
const stateSaveSeconds = Number(process.env.GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS ?? 30);
const stateGenerator = `globalstack-azure/${process.env.npm_package_version ?? 'local'}`;
let tlsListener = null, iotHubTls = null, cosmosPool = null, cosmosItems = null;
const tlsRequested = ![undefined, '', 'off'].includes(process.env.GLOBALSTACK_TLS_PORT);

const notReset = () => [
  ...(cosmosItems ? ['Cosmos DB items in the PostgreSQL backend'] : []),
  ...(dockerWorkloadsEnabled() ? ['Containers and volumes of Docker workloads whose removal the resource deletion did not complete'] : []),
];
// A snapshot is the state document plus private in-memory stores. What a reset clears and a snapshot does not hold is named here.
const notCaptured = () => [
  'Entra directory objects created through Microsoft Graph, issued tokens and signing keys: a restore starts a new directory with new keys',
  ...runtimeSnapshots(world.runtime).missing,
  'Databricks workspace contents',
  'Run history of Logic Apps workflows, Data Factory pipelines and migrations',
  'Unfinished registry uploads, pending Event Grid deliveries and diagnostics, Event Hubs events, IoT Hub devices, Search indexers and data sources',
  'Management operation IDs handed out for polling; a resource that was still provisioning continues when it is next read',
  'Runtime state kept beside the resources, such as virtual machine power states, scale set instances, stopped container groups and Container Apps revision history',
  'Recorded flows of the local portal',
  'Messages held by the Service Bus and Event Hubs emulators',
  ...notReset(),
];

let world = null;
// Optional grader interface for evaluations: a listener agents cannot reach that reads what the agent-facing listeners did.
const grader = graderConfig ? createGrader({
  settings: graderConfig, store: () => world.store, version: globalstackVersion, outbound: () => outboundPolicy.summary(),
  features: () => ({ dockerWorkloads: dockerWorkloadsEnabled(), statePersistence: Boolean(world.stateDirectory), tls: Boolean(tlsListener), azureProxy: Boolean(tlsListener?.proxy),
    cosmos: Boolean(cosmosItems), entraDataPlaneTrust: process.env.GLOBALSTACK_ENTRA_DATA_PLANE_TRUST === 'true', agentAdmin: graderConfig.allowAgentAdmin }),
  reset: { notReset, run: restartLog => replaceWorld({ restartLog }) },
  snapshots: {
    notCaptured,
    captured: () => ['search-indexes', 'digital-twins-graph', ...runtimeSnapshots(world.runtime).supported],
    capture() {
      const warnings = [];
      const dataPlanes = world.collectWarnings(warnings, () => world.stateContents.export());
      const data = serialize({ document: serializeState(world.store, { generator: stateGenerator, dataPlanes }), policy: exportPolicyState(world.store),
        sections: runtimeSnapshots(world.runtime).capture(warnings), activityLog: world.runtime.activityLogStore.records });
      return { data, resources: world.store.resourceGroups.size + world.store.resources.size + world.store.deployments.size, warnings };
    },
    restore: (data, restartLog) => replaceWorld({ restartLog, saved: deserialize(data) }),
  },
}) : null;

// Keep ordinary HTTP ports reserved between episodes. Releasing an ephemeral
// listener lets a concurrent client or worker claim its port before we rebind.
const retained = new Map();
function retainHttp(name, server, owner) {
  const entry = { server, owner };
  retained.set(name, entry);
  server.on('connection', socket => {
    const current = entry.owner;
    if (!current) return socket.destroy();
    current.sockets.add(socket);
    socket.once('close', () => current.sockets.delete(socket));
  });
}

async function bind(world, key, server, port, host, decorate) {
  const rebinding = bound.has(key);
  if (grader && world && server instanceof HttpServer && !server.listenerCount('upgrade') &&
      server.listenerCount('connection') === 1 && server.listenerCount('request') === 1) {
    retainHttp(key, server, world);
  } else server.on('connection', socket => { world?.sockets.add(socket); socket.once('close', () => world?.sockets.delete(socket)); });
  for (let attempt = 0; ; attempt += 1) {
    try {
      await new Promise((resolve, reject) => {
        // The failed listener is named so callers can say which variable moves it.
        const ready = () => { server.removeListener('error', fail); resolve(); };
        const fail = error => {
          server.removeListener('listening', ready);
          reject(Object.assign(error, { port, address: host, ...decorate }));
        };
        server.once('error', fail);
        server.listen(bound.get(key) ?? port, host, ready);
      });
      break;
    } catch (error) {
      // The port was this process's a moment ago, so a short wait is enough when the system has not released it yet.
      if (!rebinding || error.code !== 'EADDRINUSE' || attempt >= 40) throw error;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  bound.set(key, server.address().port);
}
const listen = (world, name, server = world.servers[name]) => bind(world, name, server, configuredPort(name), configuredHost(name), { globalstackEndpoint: name });

async function createWorld({ initial = false } = {}) {
  const indexing = process.env.GLOBALSTACK_INDEX_GROUPS ?? 'auto';
  const store = new ResourceStore({ indexGroups: indexing === 'auto' ? 'auto' : indexing === '1' });
  const deferIdentity = canDeferIdentity({ initial, grader, workloads: dockerWorkloadsEnabled(), env: process.env });
  const directory = episodeIdentity(() => createEntraAuthority({
    tenantId: localIdentity.tenantId, subscriptionIds: [localIdentity.subscriptionId], tenantDomain: entraDomain,
    publicUrl: process.env.GLOBALSTACK_ENTRA_PUBLIC_URL ?? null,
    localUser: { userPrincipalName: process.env.GLOBALSTACK_ENTRA_LOCAL_USER ?? `localdev@${entraDomain}` },
    clients: [{ appId: localIdentity.clientId, objectId: localIdentity.objectId, clientSecret: localIdentity.clientSecret, displayName: 'GlobalStack local identity', graphRoles: graphApplicationPermissions }],
    externalIssuers,
  }));
  const entra = deferIdentity ? null : await directory.get();
  // Data planes accept tokens from the local authority only when this is set.
  const entraTrust = trusts => process.env.GLOBALSTACK_ENTRA_DATA_PLANE_TRUST === 'true' ? withEntraTrust(trusts, entra) : trusts;
  const storageTokenTrusts = entraTrust(trustFiles.storage);
  const flow = createFlowRecorder();
  const servers = {};
  // Static Web Apps forward /api requests for a linked Function App to the local Functions listener.
  const functionsOrigin = () => servers.functions?.listening ? `http://${loopbackHost(process.env.GLOBALSTACK_HOST)}:${servers.functions.address().port}` : null;
  const broker = episodeIdentity(() => createManagedIdentityService({ store, tenantId: localIdentity.tenantId, subscriptionIds: [localIdentity.subscriptionId],
    audiences: imdsAudiences, tokenLifetimeSeconds: 3600 }));
  const imdsIdentity = deferIdentity ? null : await broker.get();
  const workloads = createDefaultWorkloads({ store, identityService: imdsIdentity, runtime: () => runtime, directory: workloadDirectory, flow });
  // Microsoft's Service Bus and Event Hubs emulators, started per namespace when one is created. The AMQPS listener signs with the local certificate.
  const messaging = createMessagingEngine({ store, directory: workloadDirectory ? join(workloadDirectory, 'messaging') : null, host: configuredHost('amqps'),
    signingKey: () => tlsListener?.material.key ?? null });
  const runtime = createEmulatorRuntime({ store, nativeFunctionsWorkers, messaging, storageTokenTrusts: workloads ? [...storageTokenTrusts, imdsIdentity.trust] : storageTokenTrusts,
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
    flow, functionsOrigin, ...workloads });

  // Optional persistence: control-plane state is loaded before anything listens and saved while running.
  const reported = new Set();
  let collected = null;
  runtime.deploymentRecovery = deploymentRecoverySnapshots(store);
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
  const stateDirectory = process.env.GLOBALSTACK_STATE_DIR
    ? createStateDirectory({ store, contents: durableContents, directory: process.env.GLOBALSTACK_STATE_DIR, generator: stateGenerator })
    : null;
  // Only the first world reads the state file. A world built by a reset or restore replaces the file instead.
  if (stateDirectory && initial) {
    if (!Number.isFinite(stateSaveSeconds) || stateSaveSeconds < 0) {
      console.error('GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS must be zero or a positive number of seconds.');
      process.exit(1);
    }
    try { await stateDirectory.ensureWritable(); }
    catch (error) {
      console.error(`The state directory ${process.env.GLOBALSTACK_STATE_DIR} is not writable (${error.code ?? error.message}). `
        + 'Give the user that runs GlobalStack write access to it, or unset GLOBALSTACK_STATE_DIR.');
      process.exit(1);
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
      }
    } catch (error) {
      console.error(`Could not load ${stateDirectory.file}: ${error.message}`);
      process.exit(1);
    }
  }
  stateDirectory?.start(stateSaveSeconds, error => console.error(`Could not save ${stateDirectory.file}: ${error.message}`));

  const listening = () => Object.fromEntries(endpointDefinitions.filter(({ name }) => servers[name]?.listening)
    .map(({ name, scheme = 'http' }) => [name, { port: servers[name].address().port, scheme }]));
  const compute = createComputeControlPlane({ store, runtime: runtime.computeRuntime });
  servers.arm = createArmServer({
    store,
    compute,
    containerGroupRuntime: runtime.containerGroupRuntime,
    // A request that outlives its world must not start anything in the runtime that was disposed under it.
    onResourcePut: args => (disposed ? undefined : runtime.syncResource(args)),
    onResourceDelete: runtime.unsyncResource,
    stateContents,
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
    messaging: () => messaging.describe(),
    tls: () => tlsDescription(),
    tlsCertificate: () => tlsListener?.material.cert ?? null,
    registryHostHandler: req => runtime.registry.handler(req),
    storageHostHandler: req => runtime.storageRouter.suffixHostHandler(req),
    keyVaultHostHandler: req => runtime.keyVaultRouter.loopbackHostHandler(req),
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
  servers.portal = createPortalServer({ store, activityLogStore: runtime.activityLogStore, flow });
  // Application Insights ingestion plus App Insights and Log Analytics query APIs on one listener.
  servers.appInsights = createAppInsightsServer({ store: runtime.appInsightsStore, trusts: trustFiles.appInsights ? entraTrust(trustFiles.appInsights) : null, resourceStore: store });
  servers.staticWebApps = createStaticWebAppsServer(runtime.staticWebAppsRouter);
  servers.entra = createServer(entra ? entra.handler() : directory.handler(authority => authority.handler()));
  const graph = authority => createGraphHandler({ authority, publicUrl: process.env.GLOBALSTACK_GRAPH_PUBLIC_URL ?? null });
  servers.graph = createServer(entra ? graph(entra) : directory.handler(graph));
  // Instance metadata for VMs. 169.254.169.254 cannot be bound locally, so VM containers get
  // AZURE_POD_IDENTITY_AUTHORITY_HOST and GLOBALSTACK_IMDS_ENDPOINT pointing at host.docker.internal on this port.
  const imds = identity => ({ compute, identity, callerFor: address => runtime.computeRuntime?.callerFor(address) ?? null });
  servers.imds = imdsIdentity ? createImdsServer(imds(imdsIdentity)) : createServer(broker.handler(identity => createImdsHandler(imds(identity))));
  servers.iotHub = createIotHubRouterServer(runtime.iotHubRouter);
  // Databricks workspace REST API, routed by the workspaceUrl host of ARM-deployed workspaces.
  const databricks = createDatabricksWorkspaceService({ store, trusts: trustFiles.databricks,
    runTask: createDatabricksRunExecutor({ image: process.env.GLOBALSTACK_DATABRICKS_SPARK_IMAGE || undefined }) });
  servers.databricks = createDatabricksWorkspaceServer(databricks);
  // Cosmos SQL items need a PostgreSQL backend, so the data plane starts only when one is configured.
  if (cosmosItems) servers.cosmos = createServer(withHostAllowlist(createCosmosItemHandler({ resourceStore: store, itemStore: cosmosItems, trusts: entraTrust(trustFiles.cosmos) })));
  // Container Apps ingress, routed by the app's ingress FQDN. Apps run only with Docker workloads, so it opens only then.
  if (workloads) servers.containerApps = createServer(withHostAllowlist(runtime.containerAppRouter.handler(), { allowedHosts: ['.globalstack.local'] }));
  // Device MQTT (and MQTT over WebSockets) on one TLS listener. GLOBALSTACK_IOTHUB_MQTT_PORT=off disables it.
  if (iotHubTls) servers.iotHubMqtt = createIotHubMqttServer({ router: runtime.iotHubRouter, tls: iotHubTls });
  // AMQP over TLS by Azure host name needs the local certificate, so it opens only with the HTTPS listener. GLOBALSTACK_AMQPS_PORT=off turns it off.
  if (messaging.amqpsServer && tlsRequested && process.env[endpointDefinition('amqps').env] !== 'off') servers.amqps = messaging.amqpsServer;
  for (const [name, server] of Object.entries(servers)) grader?.instrument(name, server);

  let disposed = false;
  async function dispose() {
    disposed = true;
    if (deferIdentity) await Promise.all([broker.dispose(), directory.dispose()]);
    else imdsIdentity.dispose();
    await databricks.dispose();
    await runtime.dispose?.();
    if (entra) entra.dispose();
  }
  return { store, runtime, stateContents, stateDirectory, collectWarnings, servers, tlsServer: null, sockets: new Set(), dispose };
}

async function openListeners(world, { initial = false } = {}) {
  if (initial && world.servers.iotHubMqtt) {
    try { await listen(world, 'iotHubMqtt'); }
    catch (error) {
      console.error(`[globalstack] IoT Hub MQTT endpoint not started: ${error.message}`);
      delete world.servers.iotHubMqtt;
      iotHubTls = null;
    }
  }
  await Promise.all(Object.keys(world.servers).filter(name => !world.servers[name].listening).map(name => listen(world, name)));
  world.runtime.computeRuntime?.setImdsEndpoint(`http://host.docker.internal:${world.servers.imds.address().port}`);
}

// The HTTPS management listener serves the same handler as the plain one, so storage and Key Vault hostnames under .localhost work on it too.
async function openTls(world) {
  if (!tlsListener) return;
  const { material } = tlsListener, arm = world.servers.arm, host = configuredHost('arm');
  const server = createHttpsServer({ key: material.key, cert: material.cert, requestTimeout: 30_000, headersTimeout: 10_000 }, arm.listeners('request')[0]);
  await bind(world, 'tls', server, tlsListener.port, host, { globalstackTls: true });
  world.tlsServer = server;
  tlsListener.port = server.address().port;
  // GLOBALSTACK_AZURE_PROXY=on also makes the management port an HTTPS proxy that answers for Azure hostnames. "strict" never forwards to another host.
  if (tlsListener.proxy) {
    attachAzureProxy(arm, { key: material.key, handler: arm.listeners('request')[0], localPort: () => arm.address().port,
      handlerFor: name => world.servers[name]?.listeners('request')[0] ?? null, passThrough: tlsListener.proxy.passThrough !== false, outboundPolicy });
  }
}
const tlsDescription = () => (tlsListener
  ? { port: tlsListener.port, certificateFile: tlsListener.certificateFile, trustFile: tlsListener.trustFile, ...(tlsListener.proxy ? { proxy: tlsListener.proxy } : {}) } : null);

async function closeListeners(world, { resetting = false } = {}) {
  const servers = [...Object.values(world.servers), ...(world.tlsServer ? [world.tlsServer] : [])];
  const reserved = new Set();
  if (resetting) {
    for (const entry of retained.values()) {
      entry.owner = null;
      entry.server.removeAllListeners('request');
      entry.server.removeAllListeners('connect');
      reserved.add(entry.server);
    }
  }
  const closed = servers.filter(server => !reserved.has(server)).map(server => new Promise(resolve => { server.close(resolve); }));
  // Open streams, such as the portal event feed or a device connection, would otherwise keep a server from closing.
  for (const socket of world.sockets) socket.destroy();
  for (const server of servers) server.closeAllConnections?.();
  await Promise.all(closed);
}

/** Discards the current world and builds a new one, empty or holding a saved snapshot. */
async function replaceWorld({ restartLog, saved = null }) {
  const old = world, warnings = [];
  await closeListeners(old, { resetting: true });
  old.stateDirectory?.stop();
  // Unregistering every resource releases what the old data planes hold: timers, workers and containers.
  try {
    const removed = await replaceState({ store: old.store, document: serializeState(new ResourceStore({ subscriptionId: old.store.subscriptionId })),
      onResourcePut: old.runtime.syncResource, onResourceDelete: old.runtime.unsyncResource });
    warnings.push(...removed.warnings);
  } catch (error) { warnings.push(`Cleanup: ${error.message}`); }
  await old.dispose().catch(error => warnings.push(`Cleanup: ${error.message}`));
  await old.stateDirectory?.idle();
  restartLog();
  outboundPolicy.resetCounts();
  const next = await createWorld();
  if (saved) {
    const azureLog = next.runtime.activityLogStore;
    // Registering the saved resources would log a write for each of them. The saved log is put back instead.
    azureLog.emit = () => null;
    try {
      const loaded = await replaceState({ store: next.store, document: saved.document, onResourcePut: next.runtime.syncResource, onResourceDelete: next.runtime.unsyncResource,
        contents: { import: planes => next.collectWarnings(warnings, () => next.stateContents.import(planes)) } });
      warnings.push(...loaded.warnings);
    } finally { delete azureLog.emit; }
    azureLog.records = saved.activityLog;
    importPolicyState(next.store, saved.policy);
    runtimeSnapshots(next.runtime).restore(saved.sections, warnings);
  }
  await next.stateDirectory?.save();
  for (const [name, entry] of retained) {
    const handler = next.servers[name].listeners('request')[0];
    entry.server.on('request', handler);
    next.servers[name] = entry.server;
  }
  world = next;
  await openListeners(next);
  await openTls(next);
  for (const entry of retained.values()) entry.owner = next;
  return { warnings };
}

if (process.env.GLOBALSTACK_COSMOS_POSTGRES_URL) {
  cosmosPool = new pg.Pool({ connectionString: process.env.GLOBALSTACK_COSMOS_POSTGRES_URL, max: 8 });
  cosmosItems = createCosmosItemStore({ pool: cosmosPool });
  await cosmosItems.initialize();
}
let iotHubCertificateDirectory = null;
if (process.env[endpointDefinition('iotHubMqtt').env] !== 'off') {
  try {
    iotHubTls = process.env.GLOBALSTACK_IOTHUB_TLS_CERT_FILE && process.env.GLOBALSTACK_IOTHUB_TLS_KEY_FILE
      ? { cert: await readFile(process.env.GLOBALSTACK_IOTHUB_TLS_CERT_FILE), key: await readFile(process.env.GLOBALSTACK_IOTHUB_TLS_KEY_FILE) }
      : await generateLocalCertificate({ directory: iotHubCertificateDirectory = await mkdtemp(join(tmpdir(), 'globalstack-iothub-')) });
    if (iotHubTls.certFile) console.log(`[globalstack] IoT Hub MQTT certificate: ${iotHubTls.certFile}`);
  } catch (error) {
    console.error(`[globalstack] IoT Hub MQTT endpoint not started: ${error.message}`);
    if (iotHubCertificateDirectory) { await rm(iotHubCertificateDirectory, { recursive: true, force: true }).catch(() => {}); iotHubCertificateDirectory = null; }
    iotHubTls = null;
  }
}

world = await createWorld({ initial: true });
await openListeners(world, { initial: true });
if (grader) await bind(null, 'grader', grader.server, configuredPort('grader'), configuredHost('grader'), { globalstackEndpoint: 'grader' });
process.env.GLOBALSTACK_APP_INSIGHTS_INGESTION_ENDPOINT ??= `http://${process.env.GLOBALSTACK_HOST ?? '127.0.0.1'}:${world.servers.appInsights.address().port}/`;

// Optional HTTPS listener for the management API, for tools that refuse plain HTTP.
const tlsPort = process.env.GLOBALSTACK_TLS_PORT;
if (tlsPort !== undefined && tlsPort !== '' && tlsPort !== 'off') {
  try {
    if (!/^\d+$/.test(tlsPort) || Number(tlsPort) > 65535) throw new Error('GLOBALSTACK_TLS_PORT must be a port number or "off".');
    const certFile = process.env.GLOBALSTACK_TLS_CERT_FILE, keyFile = process.env.GLOBALSTACK_TLS_KEY_FILE;
    if (Boolean(certFile) !== Boolean(keyFile)) throw new Error('Set GLOBALSTACK_TLS_CERT_FILE and GLOBALSTACK_TLS_KEY_FILE together.');
    const material = certFile ? { cert: await readFile(certFile, 'utf8'), key: await readFile(keyFile, 'utf8'), certFile }
      : await ensureLocalCertificate(process.env.GLOBALSTACK_TLS_DIR ?? join(homedir(), '.globalstack', 'tls'));
    // The local certificate together with the public roots Node.js ships, for tools that also need to reach real sites.
    const bundleFile = join(dirname(resolvePath(material.certFile)), 'globalstack-proxy-roots.crt');
    await writeFile(bundleFile, proxyTrustBundle(material.cert), { mode: 0o644 });
    const proxyMode = (process.env.GLOBALSTACK_AZURE_PROXY ?? '').toLowerCase();
    tlsListener = { material, port: Number(tlsPort), certificateFile: resolvePath(material.certFile), trustFile: bundleFile,
      proxy: /^(1|on|true|strict)$/.test(proxyMode)
        ? { port: world.servers.arm.address().port, trustFile: bundleFile, ...(proxyMode === 'strict' ? { passThrough: false } : {}) } : null };
    await openTls(world);
  } catch (error) {
    tlsListener = null;
    if (error.globalstackTls) throw error;
    throw new Error(`The HTTPS listener could not start: ${error.message}`);
  }
}
/** The outbound policy in effect: { mode, defaulted, allow }. */
export const outbound = (({ mode, defaulted, allow }) => ({ mode, defaulted, allow }))(outboundPolicy.summary());
/** Port and certificate of the HTTPS management listener, or null when it is off. */
export const tls = tlsDescription();

const listening = () => Object.fromEntries(endpointDefinitions.filter(({ name }) => world.servers[name]?.listening)
  .map(({ name, scheme = 'http' }) => [name, { port: world.servers[name].address().port, scheme }]));
/** Listening endpoints by name, each with its bound port and URL scheme. The grader is listed here but not in the health response agents can read. */
export const endpoints = { ...listening(), ...(grader ? { grader: { port: grader.server.address().port, scheme: 'http' } } : {}) };
// Process-level tests can discover ephemeral ports without reserving fixed ports.
process.send?.({ type: 'ready', ports: Object.fromEntries(Object.entries(endpoints).map(([name, { port }]) => [name, port])), tls });

const shutdown = async () => {
  world.stateDirectory?.stop();
  await world.stateDirectory?.save().catch(error => console.error(`Could not save ${world.stateDirectory.file}: ${error.message}`));
  await Promise.all([closeListeners(world), ...(grader ? [new Promise(resolve => { grader.server.close(resolve); grader.server.closeAllConnections?.(); })] : [])]);
  await cosmosPool?.end();
  await world.dispose();
  if (workloadDirectory) await rm(workloadDirectory, { recursive: true, force: true }).catch(() => {});
  if (iotHubCertificateDirectory) await rm(iotHubCertificateDirectory, { recursive: true, force: true }).catch(() => {});
  process.exit(0);
};

installCrashRecord({ activity: () => { if (!grader) return null; const { chainId, head, count } = grader.log.summary(); return { chainId, head, count }; } });
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
