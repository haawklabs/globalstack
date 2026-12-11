import { readFile, writeFile } from 'node:fs/promises';
import { ResourceStore } from '../../packages/core/src/resource-store.mjs';
import { createDataPlaneContents } from '../../packages/azure-data-plane/src/data-plane-contents.mjs';
import { ensureLocalCertificate } from '../../packages/core/src/local-certificate.mjs';
import { createStateDirectory } from '../../packages/core/src/state-directory.mjs';
import { parseProviderRoute } from '../../packages/azure-control-plane/src/server-support.mjs';
import { createArmServer } from '../../packages/azure-control-plane/src/server.mjs';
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
import { createImdsServer } from '../../packages/azure-data-plane/src/imds-server.mjs';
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
import { createGrader, graderSettings } from './grader.mjs';
import { replaceState } from '../../packages/azure-control-plane/src/state-endpoint.mjs';
import { serializeState } from '../../packages/core/src/state-format.mjs';
import { globalstackVersion } from '../../packages/core/src/version.mjs';

let graderConfig = null;
try { graderConfig = graderSettings(); } catch (error) { console.error(error.message); process.exit(1); }

const store = new ResourceStore();
// Local Entra authority and Microsoft Graph. The documented local identity is seeded as a Graph-privileged client.
// External federated issuers come from a JSON file of [{ issuer, jwks }].
const entraDomain = process.env.GLOBALSTACK_ENTRA_TENANT_DOMAIN ?? 'globalstack.onmicrosoft.com';
const entra = await createEntraAuthority({
  tenantId: localIdentity.tenantId, subscriptionIds: [localIdentity.subscriptionId], tenantDomain: entraDomain,
  publicUrl: process.env.GLOBALSTACK_ENTRA_PUBLIC_URL ?? null,
  localUser: { userPrincipalName: process.env.GLOBALSTACK_ENTRA_LOCAL_USER ?? `localdev@${entraDomain}` },
  clients: [{ appId: localIdentity.clientId, objectId: localIdentity.objectId, clientSecret: localIdentity.clientSecret, displayName: 'GlobalStack local identity', graphRoles: graphApplicationPermissions }],
  externalIssuers: process.env.GLOBALSTACK_ENTRA_EXTERNAL_ISSUERS_FILE ? JSON.parse(await readFile(process.env.GLOBALSTACK_ENTRA_EXTERNAL_ISSUERS_FILE, 'utf8')) : [],
});
// Data planes accept tokens from the local authority only when this is set.
const entraTrust = trusts => process.env.GLOBALSTACK_ENTRA_DATA_PLANE_TRUST === 'true' ? withEntraTrust(trusts, entra) : trusts;
const nativeFunctionsWorkers = process.env.GLOBALSTACK_FUNCTIONS_WORKERS_FILE
  ? JSON.parse(await readFile(process.env.GLOBALSTACK_FUNCTIONS_WORKERS_FILE, 'utf8')) : [];
const storageTokenTrusts = entraTrust(process.env.GLOBALSTACK_STORAGE_TOKEN_TRUSTS_FILE
  ? JSON.parse(await readFile(process.env.GLOBALSTACK_STORAGE_TOKEN_TRUSTS_FILE, 'utf8')) : []);
const keyVaultTokenTrusts = entraTrust(process.env.GLOBALSTACK_KEY_VAULT_TOKEN_TRUSTS_FILE
  ? JSON.parse(await readFile(process.env.GLOBALSTACK_KEY_VAULT_TOKEN_TRUSTS_FILE, 'utf8')) : []);
const searchTokenTrusts = entraTrust(process.env.GLOBALSTACK_SEARCH_TOKEN_TRUSTS_FILE
  ? JSON.parse(await readFile(process.env.GLOBALSTACK_SEARCH_TOKEN_TRUSTS_FILE, 'utf8')) : []);
const cognitiveTokenTrusts = entraTrust(process.env.GLOBALSTACK_COGNITIVE_TOKEN_TRUSTS_FILE
  ? JSON.parse(await readFile(process.env.GLOBALSTACK_COGNITIVE_TOKEN_TRUSTS_FILE, 'utf8')) : []);
const flow = createFlowRecorder();
const loopbackHost = host => !host || ['0.0.0.0', '::', '[::]'].includes(host) ? '127.0.0.1' : host;
// Static Web Apps forward /api requests for a linked Function App to the local Functions listener.
const functionsOrigin = () => functionsServer.listening ? `http://${loopbackHost(process.env.GLOBALSTACK_HOST)}:${functionsServer.address().port}` : null;
// Managed identity tokens for VMs (instance metadata) and for the workloads below.
const imdsAudiences = ['https://management.azure.com', 'https://management.azure.com/', 'https://management.core.windows.net/',
  'https://storage.azure.com', 'https://storage.azure.com/', 'https://vault.azure.net', 'https://vault.azure.net/', 'https://database.windows.net/',
  'https://servicebus.azure.net', 'https://servicebus.azure.net/', 'https://eventhubs.azure.net', 'https://cognitiveservices.azure.com',
  'https://cognitiveservices.azure.com/', 'https://search.azure.com', 'https://ossrdbms-aad.database.windows.net', 'https://graph.microsoft.com/'];
const imdsIdentity = await createManagedIdentityService({ store, tenantId: localIdentity.tenantId, subscriptionIds: [localIdentity.subscriptionId],
  audiences: imdsAudiences, tokenLifetimeSeconds: 3600 });
// With Docker workloads enabled, apps that name a local container image run, and storage accepts their identity tokens.
if (dockerWorkloadsEnabled()) {
  try { minimumFreeDiskBytes(); } catch (error) { console.error(error.message); process.exit(1); }
}
const workloadDirectory = dockerWorkloadsEnabled() ? await mkdtemp(join(tmpdir(), 'globalstack-workloads-')) : null;
const workloads = createDefaultWorkloads({ store, identityService: imdsIdentity, runtime: () => runtime, directory: workloadDirectory, flow });
const runtime = createEmulatorRuntime({ store, nativeFunctionsWorkers, storageTokenTrusts: workloads ? [...storageTokenTrusts, imdsIdentity.trust] : storageTokenTrusts,
  keyVaultTokenTrusts, searchTokenTrusts, cognitiveTokenTrusts, flow, functionsOrigin, ...workloads });

// Optional grader interface for evaluations: a listener agents cannot reach that reads what the agent-facing listeners did.
const grader = graderConfig ? createGrader({
  settings: graderConfig, store, version: globalstackVersion,
  features: () => ({ dockerWorkloads: dockerWorkloadsEnabled(), statePersistence: Boolean(stateDirectory), tls: Boolean(tlsListener), azureProxy: Boolean(tlsListener?.proxy),
    cosmos: Boolean(cosmosServer), entraDataPlaneTrust: process.env.GLOBALSTACK_ENTRA_DATA_PLANE_TRUST === 'true', agentAdmin: graderConfig.allowAgentAdmin }),
  reset: {
    // What the steps in run() leave behind. Only a process restart clears these.
    notReset: () => [
      'Azure activity log: earlier events stay, and deleting the resources adds delete events',
      'Azure Policy definitions, assignments, exemptions and policy events',
      'Entra directory objects created through Microsoft Graph, and issued tokens',
      'Metrics, and Log Analytics or Application Insights records not removed with their workspace or component',
      'Databricks workspace contents',
      'Run history of Logic Apps workflows, Data Factory pipelines and migrations',
      'Management operation IDs already handed out for polling',
      ...(cosmosServer ? ['Cosmos DB items in the PostgreSQL backend'] : []),
      ...(dockerWorkloadsEnabled() ? ['Containers and volumes of Docker workloads whose removal the resource deletion did not complete'] : []),
    ],
    async run() {
      const result = await replaceState({ store, document: serializeState(new ResourceStore({ subscriptionId: store.subscriptionId })),
        onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource, contents: stateContents });
      flow.clear();
      return result;
    },
  },
}) : null;

const listeners = new Map();
async function listen(name, server) {
  const port = configuredPort(name), host = configuredHost(name);
  if (name !== 'grader') grader?.instrument(name, server);
  await new Promise((resolve, reject) => {
    // The failed listener is named so callers can say which variable moves it.
    const fail = error => reject(Object.assign(error, { globalstackEndpoint: name, port, address: host }));
    server.once('error', fail);
    server.listen(port, host, () => {
      server.removeListener('error', fail);
      resolve();
    });
  });
  listeners.set(name, server);
}
const listening = () => Object.fromEntries(endpointDefinitions.filter(({ name }) => listeners.has(name))
  .map(({ name, scheme = 'http' }) => [name, { port: listeners.get(name).address().port, scheme }]));

// Optional persistence: control-plane state is loaded before anything listens and saved while running.
const stateSaveSeconds = Number(process.env.GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS ?? 30);
const reported = new Set();
const stateContents = createDataPlaneContents(runtime, { onWarning: message => { if (!reported.has(message)) { reported.add(message); console.error(`State: ${message}`); } } });
const stateDirectory = process.env.GLOBALSTACK_STATE_DIR
  ? createStateDirectory({ store, contents: stateContents, directory: process.env.GLOBALSTACK_STATE_DIR, generator: `globalstack-azure/${process.env.npm_package_version ?? 'local'}` })
  : null;
if (stateDirectory) {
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
        catch (error) { console.error(`Could not restore ${resource.id} in the local runtime: ${error.message}`); }
      }
      stateContents.import(loaded.dataPlanes);
      stateDirectory.markSaved();
    }
  } catch (error) {
    console.error(`Could not load ${stateDirectory.file}: ${error.message}`);
    process.exit(1);
  }
  stateDirectory.start(stateSaveSeconds, error => console.error(`Could not save ${stateDirectory.file}: ${error.message}`));
}

const compute = createComputeControlPlane({ store, runtime: runtime.computeRuntime });
const armServer = createArmServer({
  store,
  compute,
  containerGroupRuntime: runtime.containerGroupRuntime,
  onResourcePut: runtime.syncResource,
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
  endpoints: listening,
  tls: () => tlsListener ? { port: tlsListener.port, certificateFile: tlsListener.certificateFile, trustFile: tlsListener.trustFile, ...(tlsListener.proxy ? { proxy: tlsListener.proxy } : {}) } : null,
  storageHostHandler: req => runtime.storageRouter.suffixHostHandler(req),
  keyVaultHostHandler: req => runtime.keyVaultRouter.loopbackHostHandler(req),
});
const blobServer = createBlobStorageServer(runtime.storageRouter);
const queueServer = createQueueStorageServer(runtime.storageRouter);
const tableServer = createTableStorageServer(runtime.storageRouter);
const appConfigurationServer = createAppConfigurationRouterServer(runtime.appConfigurationRouter);
const edgeServer = createEdgeRouterServer(runtime.edgeRouter);
const eventGridServer = createEventGridRouterServer(runtime.eventGridRouter);
const functionsServer = createFunctionsRouterServer(runtime.functionsRouter);
const kubernetesServer = createKubernetesRouterServer(runtime.kubernetesRouter);
const keyVaultServer = createKeyVaultRouterServer(runtime.keyVaultRouter);
const searchServer = createSearchRouterServer(runtime.searchRouter);
const apiManagementServer = createApiManagementRouterServer(runtime.apiManagementRouter);
const cognitiveServer = createCognitiveServicesRouterServer(runtime.cognitiveServicesRouter);
const iotHubServer = createIotHubRouterServer(runtime.iotHubRouter);
// Device MQTT (and MQTT over WebSockets) on one TLS listener. GLOBALSTACK_IOTHUB_MQTT_PORT=off disables it.
let iotHubMqttServer = null;
if (process.env[endpointDefinition('iotHubMqtt').env] !== 'off') {
  try {
    const tls = process.env.GLOBALSTACK_IOTHUB_TLS_CERT_FILE && process.env.GLOBALSTACK_IOTHUB_TLS_KEY_FILE
      ? { cert: await readFile(process.env.GLOBALSTACK_IOTHUB_TLS_CERT_FILE), key: await readFile(process.env.GLOBALSTACK_IOTHUB_TLS_KEY_FILE) }
      : await generateLocalCertificate({ directory: await mkdtemp(join(tmpdir(), 'globalstack-iothub-')) });
    if (tls.certFile) console.log(`[globalstack] IoT Hub MQTT certificate: ${tls.certFile}`);
    iotHubMqttServer = createIotHubMqttServer({ router: runtime.iotHubRouter, tls });
    await listen('iotHubMqtt', iotHubMqttServer);
  } catch (error) {
    console.error(`[globalstack] IoT Hub MQTT endpoint not started: ${error.message}`);
    iotHubMqttServer = null;
  }
}
// Read-only local portal: resources, deployments, activity and live data-plane flow.
// Application Insights ingestion plus App Insights and Log Analytics query APIs on one listener.
const appInsightsTokenTrusts = process.env.GLOBALSTACK_APP_INSIGHTS_TOKEN_TRUSTS_FILE
  ? entraTrust(JSON.parse(await readFile(process.env.GLOBALSTACK_APP_INSIGHTS_TOKEN_TRUSTS_FILE, 'utf8'))) : null;
const appInsightsServer = createAppInsightsServer({ store: runtime.appInsightsStore, trusts: appInsightsTokenTrusts, resourceStore: store });
const portalServer = createPortalServer({ store, activityLogStore: runtime.activityLogStore, flow });
const staticWebAppsServer = createStaticWebAppsServer(runtime.staticWebAppsRouter);
const entraServer = createServer(entra.handler());
const graphServer = createServer(createGraphHandler({ authority: entra, publicUrl: process.env.GLOBALSTACK_GRAPH_PUBLIC_URL ?? null }));
// Instance metadata for VMs. 169.254.169.254 cannot be bound locally, so VM containers get
// AZURE_POD_IDENTITY_AUTHORITY_HOST and GLOBALSTACK_IMDS_ENDPOINT pointing at host.docker.internal on this port.
const imdsServer = createImdsServer({ compute, identity: imdsIdentity, callerFor: address => runtime.computeRuntime?.callerFor(address) ?? null });
// Databricks workspace REST API, routed by the workspaceUrl host of ARM-deployed workspaces.
const databricksTokenTrusts = process.env.GLOBALSTACK_DATABRICKS_TOKEN_TRUSTS_FILE
  ? JSON.parse(await readFile(process.env.GLOBALSTACK_DATABRICKS_TOKEN_TRUSTS_FILE, 'utf8')) : [];
const databricks = createDatabricksWorkspaceService({ store, trusts: databricksTokenTrusts,
  runTask: createDatabricksRunExecutor({ image: process.env.GLOBALSTACK_DATABRICKS_SPARK_IMAGE || undefined }) });
const databricksServer = createDatabricksWorkspaceServer(databricks);
// Cosmos SQL items need a PostgreSQL backend, so the data plane starts only when one is configured.
let cosmosServer = null, cosmosPool = null;
if (process.env.GLOBALSTACK_COSMOS_POSTGRES_URL) {
  cosmosPool = new pg.Pool({ connectionString: process.env.GLOBALSTACK_COSMOS_POSTGRES_URL, max: 8 });
  const itemStore = createCosmosItemStore({ pool: cosmosPool });
  await itemStore.initialize();
  const trusts = entraTrust(process.env.GLOBALSTACK_COSMOS_TOKEN_TRUSTS_FILE ? JSON.parse(await readFile(process.env.GLOBALSTACK_COSMOS_TOKEN_TRUSTS_FILE, 'utf8')) : []);
  cosmosServer = createServer(withHostAllowlist(createCosmosItemHandler({ resourceStore: store, itemStore, trusts })));
}
// Container Apps ingress, routed by the app's ingress FQDN. Apps run only with Docker workloads, so it opens only then.
const containerAppsServer = workloads
  ? createServer(withHostAllowlist(runtime.containerAppRouter.handler(), { allowedHosts: ['.globalstack.local'] })) : null;

await Promise.all(Object.entries({
  arm: armServer, blob: blobServer, queue: queueServer, table: tableServer, keyVault: keyVaultServer, edge: edgeServer,
  appConfiguration: appConfigurationServer, eventGrid: eventGridServer, functions: functionsServer, kubernetes: kubernetesServer,
  search: searchServer, apiManagement: apiManagementServer, cognitive: cognitiveServer, portal: portalServer,
  appInsights: appInsightsServer, staticWebApps: staticWebAppsServer, entra: entraServer, graph: graphServer, imds: imdsServer,
  iotHub: iotHubServer, databricks: databricksServer, ...(cosmosServer ? { cosmos: cosmosServer } : {}), ...(containerAppsServer ? { containerApps: containerAppsServer } : {}),
}).map(([name, server]) => listen(name, server)));
runtime.computeRuntime?.setImdsEndpoint(`http://host.docker.internal:${imdsServer.address().port}`);
if (grader) await listen('grader', grader.server);
process.env.GLOBALSTACK_APP_INSIGHTS_INGESTION_ENDPOINT ??= `http://${process.env.GLOBALSTACK_HOST ?? '127.0.0.1'}:${appInsightsServer.address().port}/`;

// Optional HTTPS listener for the management API, for tools that refuse plain HTTP. It serves the same handler,
// so storage and Key Vault hostnames under .localhost work on it too.
let tlsListener = null;
const tlsPort = process.env.GLOBALSTACK_TLS_PORT;
if (tlsPort !== undefined && tlsPort !== '' && tlsPort !== 'off') {
  try {
    if (!/^\d+$/.test(tlsPort) || Number(tlsPort) > 65535) throw new Error('GLOBALSTACK_TLS_PORT must be a port number or "off".');
    const certFile = process.env.GLOBALSTACK_TLS_CERT_FILE, keyFile = process.env.GLOBALSTACK_TLS_KEY_FILE;
    if (Boolean(certFile) !== Boolean(keyFile)) throw new Error('Set GLOBALSTACK_TLS_CERT_FILE and GLOBALSTACK_TLS_KEY_FILE together.');
    const material = certFile ? { cert: await readFile(certFile, 'utf8'), key: await readFile(keyFile, 'utf8'), certFile }
      : await ensureLocalCertificate(process.env.GLOBALSTACK_TLS_DIR ?? join(homedir(), '.globalstack', 'tls'));
    const server = createHttpsServer({ key: material.key, cert: material.cert, requestTimeout: 30_000, headersTimeout: 10_000 }, armServer.listeners('request')[0]);
    const host = configuredHost('arm');
    await new Promise((resolve, reject) => {
      const fail = error => reject(Object.assign(error, { port: Number(tlsPort), address: host, globalstackTls: true }));
      server.once('error', fail);
      server.listen(Number(tlsPort), host, () => { server.removeListener('error', fail); resolve(); });
    });
    // The local certificate together with the public roots Node.js ships, for tools that also need to reach real sites.
    const bundleFile = join(dirname(resolvePath(material.certFile)), 'globalstack-proxy-roots.crt');
    await writeFile(bundleFile, proxyTrustBundle(material.cert), { mode: 0o644 });
    tlsListener = { server, port: server.address().port, certificateFile: resolvePath(material.certFile), trustFile: bundleFile };
    // GLOBALSTACK_AZURE_PROXY=on also makes the management port an HTTPS proxy that answers for Azure hostnames.
    if (/^(1|on|true)$/i.test(process.env.GLOBALSTACK_AZURE_PROXY ?? '')) {
      attachAzureProxy(armServer, { key: material.key, handler: armServer.listeners('request')[0], localPort: () => armServer.address().port });
      tlsListener.proxy = { port: armServer.address().port, trustFile: bundleFile };
    }
  } catch (error) {
    if (error.globalstackTls) throw error;
    throw new Error(`The HTTPS listener could not start: ${error.message}`);
  }
}
/** Port and certificate of the HTTPS management listener, or null when it is off. */
export const tls = tlsListener ? { port: tlsListener.port, certificateFile: tlsListener.certificateFile, trustFile: tlsListener.trustFile, ...(tlsListener.proxy ? { proxy: tlsListener.proxy } : {}) } : null;

/** Listening endpoints by name, each with its bound port and URL scheme. The grader is listed here but not in the health response agents can read. */
export const endpoints = { ...listening(), ...(grader ? { grader: { port: grader.server.address().port, scheme: 'http' } } : {}) };
// Process-level tests can discover ephemeral ports without reserving fixed ports.
process.send?.({ type: 'ready', ports: Object.fromEntries(Object.entries(endpoints).map(([name, { port }]) => [name, port])), tls });

const shutdown = async () => {
  stateDirectory?.stop();
  await stateDirectory?.save().catch(error => console.error(`Could not save ${stateDirectory.file}: ${error.message}`));
  await Promise.all([...listeners.values(), ...(tlsListener ? [tlsListener.server] : [])].map(server => new Promise(resolve => {
    server.close(resolve);
    // Open streams, such as the portal event feed, would otherwise hold the process open.
    server.closeAllConnections?.();
  })));
  imdsIdentity.dispose();
  await cosmosPool?.end();
  await databricks.dispose();
  await runtime.dispose?.();
  if (workloadDirectory) await rm(workloadDirectory, { recursive: true, force: true }).catch(() => {});
  entra.dispose();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
