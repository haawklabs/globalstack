import { readFile } from 'node:fs/promises';
import { ResourceStore } from '../../packages/core/src/resource-store.mjs';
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
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabricksWorkspaceServer, createDatabricksWorkspaceService } from '../../packages/azure-data-plane/src/databricks-workspace.mjs';
import { createDatabricksRunExecutor } from '../../packages/azure-data-plane/src/databricks-run-executor.mjs';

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
const runtime = createEmulatorRuntime({ store, nativeFunctionsWorkers, storageTokenTrusts, keyVaultTokenTrusts, searchTokenTrusts, cognitiveTokenTrusts, flow, functionsOrigin });

async function listen(server, port, host = process.env.GLOBALSTACK_HOST ?? '127.0.0.1') {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

const compute = createComputeControlPlane({ store, runtime: runtime.computeRuntime });
const armServer = createArmServer({
  store,
  compute,
  onResourcePut: runtime.syncResource,
  onResourceDelete: runtime.unsyncResource,
  workflowRunner: runtime.workflowRunner,
  dataFactoryRunner: runtime.dataFactoryRunner,
  migrationRunner: runtime.migrationRunner,
  metricStore: runtime.metricStore,
  kubernetesRouter: runtime.kubernetesRouter,
  functionsRouter: runtime.functionsRouter,
  appServiceRouter: runtime.appServiceRouter,
  searchRouter: runtime.searchRouter,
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
const iotHubMqttPort = process.env.GLOBALSTACK_IOTHUB_MQTT_PORT ?? '8883';
if (iotHubMqttPort !== 'off') {
  try {
    const tls = process.env.GLOBALSTACK_IOTHUB_TLS_CERT_FILE && process.env.GLOBALSTACK_IOTHUB_TLS_KEY_FILE
      ? { cert: await readFile(process.env.GLOBALSTACK_IOTHUB_TLS_CERT_FILE), key: await readFile(process.env.GLOBALSTACK_IOTHUB_TLS_KEY_FILE) }
      : await generateLocalCertificate({ directory: await mkdtemp(join(tmpdir(), 'globalstack-iothub-')) });
    if (tls.certFile) console.log(`[globalstack] IoT Hub MQTT certificate: ${tls.certFile}`);
    iotHubMqttServer = createIotHubMqttServer({ router: runtime.iotHubRouter, tls });
    await listen(iotHubMqttServer, Number(iotHubMqttPort));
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
const imdsAudiences = ['https://management.azure.com', 'https://management.azure.com/', 'https://management.core.windows.net/',
  'https://storage.azure.com', 'https://storage.azure.com/', 'https://vault.azure.net', 'https://vault.azure.net/', 'https://database.windows.net/',
  'https://servicebus.azure.net', 'https://servicebus.azure.net/', 'https://eventhubs.azure.net', 'https://cognitiveservices.azure.com',
  'https://cognitiveservices.azure.com/', 'https://search.azure.com', 'https://ossrdbms-aad.database.windows.net', 'https://graph.microsoft.com/'];
const imdsIdentity = await createManagedIdentityService({ store, tenantId: localIdentity.tenantId, subscriptionIds: [localIdentity.subscriptionId],
  audiences: imdsAudiences, tokenLifetimeSeconds: 3600 });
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

await Promise.all([
  listen(armServer, Number(process.env.GLOBALSTACK_ARM_PORT ?? 4770), process.env.GLOBALSTACK_ARM_HOST ?? process.env.GLOBALSTACK_HOST ?? '127.0.0.1'),
  listen(blobServer, Number(process.env.GLOBALSTACK_BLOB_PORT ?? 10000)),
  listen(queueServer, Number(process.env.GLOBALSTACK_QUEUE_PORT ?? 10001)),
  listen(tableServer, Number(process.env.GLOBALSTACK_TABLE_PORT ?? 10002)),
  listen(keyVaultServer, Number(process.env.GLOBALSTACK_KEY_VAULT_PORT ?? 10003)),
  listen(edgeServer, Number(process.env.GLOBALSTACK_EDGE_PORT ?? 10004)),
  listen(appConfigurationServer, Number(process.env.GLOBALSTACK_APP_CONFIGURATION_PORT ?? 8483)),
  listen(eventGridServer, Number(process.env.GLOBALSTACK_EVENT_GRID_PORT ?? 6010)),
  listen(functionsServer, Number(process.env.GLOBALSTACK_FUNCTIONS_PORT ?? 7071)),
  listen(kubernetesServer, Number(process.env.GLOBALSTACK_KUBERNETES_PORT ?? 10005)),
  listen(searchServer, Number(process.env.GLOBALSTACK_SEARCH_PORT ?? 10006)),
  listen(apiManagementServer, Number(process.env.GLOBALSTACK_API_MANAGEMENT_PORT ?? 10007)),
  listen(cognitiveServer, Number(process.env.GLOBALSTACK_COGNITIVE_PORT ?? 10008)),
  listen(portalServer, Number(process.env.GLOBALSTACK_PORTAL_PORT ?? 10010)),
  listen(appInsightsServer, Number(process.env.GLOBALSTACK_APP_INSIGHTS_PORT ?? 10011)),
  listen(staticWebAppsServer, Number(process.env.GLOBALSTACK_STATIC_WEB_APPS_PORT ?? 10014)),
  listen(entraServer, Number(process.env.GLOBALSTACK_ENTRA_PORT ?? 10012)),
  listen(graphServer, Number(process.env.GLOBALSTACK_GRAPH_PORT ?? 10013)),
  listen(imdsServer, Number(process.env.GLOBALSTACK_IMDS_PORT ?? 10016), process.env.GLOBALSTACK_IMDS_HOST ?? process.env.GLOBALSTACK_HOST ?? '127.0.0.1'),
  listen(iotHubServer, Number(process.env.GLOBALSTACK_IOTHUB_PORT ?? 10015)),
  listen(databricksServer, Number(process.env.GLOBALSTACK_DATABRICKS_PORT ?? 10017)),
  ...(cosmosServer ? [listen(cosmosServer, Number(process.env.GLOBALSTACK_COSMOS_PORT ?? 8081))] : []),
]);
runtime.computeRuntime?.setImdsEndpoint(`http://host.docker.internal:${imdsServer.address().port}`);
process.env.GLOBALSTACK_APP_INSIGHTS_INGESTION_ENDPOINT ??= `http://${process.env.GLOBALSTACK_HOST ?? '127.0.0.1'}:${appInsightsServer.address().port}/`;

// Process-level tests can discover ephemeral ports without reserving fixed ports.
process.send?.({ type: 'ready', ports: {
  arm: armServer.address().port, search: searchServer.address().port, apiManagement: apiManagementServer.address().port, cognitive: cognitiveServer.address().port, portal: portalServer.address().port, appInsights: appInsightsServer.address().port, imds: imdsServer.address().port,
  staticWebApps: staticWebAppsServer.address().port,
  entra: entraServer.address().port, graph: graphServer.address().port,
  iotHub: iotHubServer.address().port,
  ...(iotHubMqttServer ? { iotHubMqtt: iotHubMqttServer.address().port } : {}),
  databricks: databricksServer.address().port,
  ...(cosmosServer ? { cosmos: cosmosServer.address().port } : {}),
} });

const shutdown = async () => {
  await Promise.all([
    new Promise(resolve => armServer.close(resolve)),
    new Promise(resolve => blobServer.close(resolve)),
    new Promise(resolve => queueServer.close(resolve)),
    new Promise(resolve => tableServer.close(resolve)),
    new Promise(resolve => keyVaultServer.close(resolve)),
    new Promise(resolve => edgeServer.close(resolve)),
    new Promise(resolve => appConfigurationServer.close(resolve)),
    new Promise(resolve => eventGridServer.close(resolve)),
    new Promise(resolve => functionsServer.close(resolve)),
    new Promise(resolve => kubernetesServer.close(resolve)),
    new Promise(resolve => searchServer.close(resolve)),
    new Promise(resolve => apiManagementServer.close(resolve)),
    new Promise(resolve => cognitiveServer.close(resolve)),
    new Promise(resolve => portalServer.close(resolve)),
    new Promise(resolve => appInsightsServer.close(resolve)),
    new Promise(resolve => staticWebAppsServer.close(resolve)),
    new Promise(resolve => entraServer.close(resolve)),
    new Promise(resolve => graphServer.close(resolve)),
    new Promise(resolve => imdsServer.close(resolve)),
    new Promise(resolve => iotHubServer.close(resolve)),
    ...(iotHubMqttServer ? [new Promise(resolve => iotHubMqttServer.close(resolve))] : []),
    new Promise(resolve => databricksServer.close(resolve)),
    ...(cosmosServer ? [new Promise(resolve => cosmosServer.close(resolve))] : []),
  ]);
  imdsIdentity.dispose();
  await cosmosPool?.end();
  await databricks.dispose();
  await runtime.dispose?.();
  entra.dispose();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
