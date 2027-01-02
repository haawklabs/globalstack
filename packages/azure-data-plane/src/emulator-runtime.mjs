import { createRegistryDistribution } from './registry-distribution.mjs';
import { reclaimOrphanedWorkloads } from './workload-owner.mjs';
import { dockerWorkloadsEnabled } from './docker-workloads.mjs';
import { createComputeRuntime } from './compute-runtime.mjs';
import { createContainerGroupRuntime } from './container-group-runtime.mjs';
import { createCognitiveServicesRouter, createLocalEmbedder } from './cognitive-services-router.mjs';
import { createFunctionAppAuthorizer } from './function-app-auth.mjs';
import { createContainerAppRouter } from './container-app-router.mjs';
import { createStaticWebAppsRouter } from './static-web-apps-router.mjs';
import { URL } from 'node:url';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { createActivityLogStore } from './activity-log-store.mjs';
import { createAppConfigurationRouter } from './app-configuration-router.mjs';
import { createApiManagementRouter } from './api-management-router.mjs';
import { createDigitalTwinsRouter } from './digital-twins-router.mjs';
import { createDnsRegistry } from './dns-registry.mjs';
import { createEdgeRouter } from './edge-router.mjs';
import { createEventGridRouter } from './event-grid-router.mjs';
import { createNativeFunctionsLifecycle, isNativeFunction } from './native-functions-lifecycle.mjs';
import { createFunctionsRouter } from './functions-router.mjs';
import { createAppServiceRouter } from './app-service-router.mjs';
import { createAppServiceLifecycle } from './app-service-lifecycle.mjs';
import { isWebAppKind } from '../../core/src/app-service-sites.mjs';
import { createIotHubRouter } from './iot-hub-router.mjs';
import { createEventHubsRouter } from './event-hubs-router.mjs';
import { createKubernetesRouter } from './kubernetes-router.mjs';
import { createKeyVaultRouter } from './key-vault-router.mjs';
import { createLogAnalyticsStore } from './log-analytics-store.mjs';
import { createAppInsightsStore } from './app-insights-store.mjs';
import { createMetricStore } from './metric-store.mjs';
import { createMigrationPlanRunner } from './migration-plan-runner.mjs';
import { createNetworkModel } from './network-model.mjs';
import { createRelationalBackendManager } from './relational-backend-manager.mjs';
import { createSearchRouter } from './search-router.mjs';
import { createServiceDiscoveryRegistry } from './service-discovery-registry.mjs';
import { createStorageDataPlaneRouter } from './storage-router.mjs';
import { StorageEventDelivery } from './storage-event-delivery.mjs';
import { createWafEvaluator } from './waf-evaluator.mjs';
import { createWorkflowRunner } from './workflow-runner.mjs';
import { createDataFactoryRunner } from './data-factory-runner.mjs';
import { privateLinkPath } from './private-link-access.mjs';

export const apimPolicyTypes = /^Microsoft\.ApiManagement\/service\/(policies|apis\/policies|products\/policies|apis\/operations\/policies)$/;
// service/{s}/policies/policy, service/{s}/apis/{a}/policies/policy, service/{s}/products/{p}/policies/policy, service/{s}/apis/{a}/operations/{o}/policies/policy
function apimPolicyScope(typePath) {
  const parts = String(typePath).split('/');
  return { serviceName: parts[1], apiId: parts[2] === 'apis' ? parts[3] : null, productId: parts[2] === 'products' ? parts[3] : undefined,
    operationId: parts[2] === 'apis' && parts[4] === 'operations' ? parts[5] : undefined };
}
const apimChildTypes = /^Microsoft\.ApiManagement\/service\/(backends|caches|loggers|diagnostics|apis\/diagnostics|products|products\/apis|subscriptions)$/;

// llm-emit-token-metric values become customMetrics on the component behind the APIM logger.
function apiManagementTokenMetric(resourceStore, appInsightsStore, record) {
  const component = record.logger?.resourceId ? resourceStore.resources.get(String(record.logger.resourceId).toLowerCase()) : null;
  const iKey = record.logger?.instrumentationKey ?? component?.properties?.InstrumentationKey;
  if (!iKey) return;
  appInsightsStore.track([{ name: 'Microsoft.ApplicationInsights.Metric', iKey, time: record.time,
    tags: { 'ai.cloud.role': record.serviceName },
    data: { baseType: 'MetricData', baseData: { ver: 2, metrics: [{ name: record.name, ns: record.namespace, value: record.value, count: 1 }],
      properties: { ...record.dimensions } } } }]);
}

// A stored setting can come from an import, so its shape is not certain.
const enablesLog = ({ logs }, category) => Array.isArray(logs)
  && logs.some(log => log && log.enabled !== false && (log.category === category || log.categoryGroup === 'allLogs'));

// Workspaces whose diagnostic setting on the named APIM service enables the given log category.
function apiManagementLogWorkspaces(resourceStore, serviceName, category) {
  const out = [];
  for (const service of resourceStore.resources.values()) {
    if (service.type !== 'Microsoft.ApiManagement/service' || String(service.name).toLowerCase() !== String(serviceName).toLowerCase()) continue;
    for (const setting of resourceStore.resources.values()) {
      if (setting.type !== 'Microsoft.Insights/diagnosticSettings' || !setting.properties?.workspaceId) continue;
      const scope = String(setting.properties.scope ?? setting.id.replace(/\/providers\/Microsoft\.Insights\/diagnosticSettings\/[^/]+$/i, '')).toLowerCase();
      if (scope !== String(service.id).toLowerCase()) continue;
      if (enablesLog(setting.properties, category)) {
        out.push({ workspace: setting.properties.workspaceId, resourceId: String(service.id).toLowerCase() });
      }
    }
  }
  return out;
}

// Each gateway request becomes an ApiManagementGatewayLogs row and, when the API has an Application Insights
// diagnostic, a request with one dependency per backend or policy call. "Request Id" carries the correlation ID.
function apiManagementGatewayLog(resourceStore, appInsightsStore, record) {
  for (const target of apiManagementLogWorkspaces(resourceStore, record.serviceName, 'GatewayLogs')) {
    appInsightsStore.writeLogs({ workspace: target.workspace, table: 'ApiManagementGatewayLogs', rows: [{ TimeGenerated: record.time, CorrelationId: record.correlationId,
      OperationName: 'Microsoft.ApiManagement/GatewayLogs', ApiId: record.apiId, OperationId: record.operationId, Method: record.method, Url: record.url,
      BackendUrl: record.backendUrl, ResponseCode: record.status, BackendResponseCode: record.backendStatus, TotalTime: record.durationMs,
      IsRequestSuccess: record.status < 400, Region: 'local', _ResourceId: target.resourceId, Type: 'ApiManagementGatewayLogs' }] });
  }
  const component = record.logger?.resourceId ? resourceStore.resources.get(String(record.logger.resourceId).toLowerCase()) : null;
  const iKey = record.logger?.instrumentationKey ?? component?.properties?.InstrumentationKey;
  if (!iKey) return;
  const operationId = record.correlationId.replace(/-/g, ''), tags = { 'ai.cloud.role': record.serviceName, 'ai.operation.id': operationId, 'ai.operation.name': `${record.method} ${new URL(record.url).pathname}` };
  const envelope = (baseType, baseData) => ({ name: `Microsoft.ApplicationInsights.${baseType.replace('Data', '')}`, iKey, time: record.time, tags, data: { baseType, baseData } });
  appInsightsStore.track([
    envelope('RequestData', { ver: 2, id: operationId.slice(0, 16), name: tags['ai.operation.name'], url: record.url, responseCode: String(record.status), success: record.status < 400,
      duration: msDuration(record.durationMs), properties: { 'Request Id': record.correlationId, 'API Name': record.apiId, 'Operation Name': record.operationId, 'Service ID': record.serviceName } }),
    ...record.dependencies.map((item, index) => envelope('RemoteDependencyData', { ver: 2, id: `${operationId.slice(0, 14)}${String(index).padStart(2, '0')}`, name: item.name, target: item.target, type: 'HTTP',
      resultCode: String(item.status), success: item.status < 400, duration: msDuration(item.ms) })),
  ]);
}

function msDuration(ms) {
  const total = Math.max(0, Math.round(ms));
  return `00.00:${String(Math.floor(total / 60000) % 60).padStart(2, '0')}:${String(Math.floor(total / 1000) % 60).padStart(2, '0')}.${String(total % 1000).padStart(3, '0')}000`;
}

// ApiManagementGatewayLlmLog rows go to each workspace whose diagnostic setting on the APIM service enables GatewayLlmLogs.
function apiManagementLlmLog(resourceStore, appInsightsStore, row) {
  const services = [...resourceStore.resources.values()].filter(resource => resource.type === 'Microsoft.ApiManagement/service'
    && String(resource.name).toLowerCase() === String(row.ServiceName).toLowerCase());
  for (const service of services) {
    for (const setting of resourceStore.resources.values()) {
      if (setting.type !== 'Microsoft.Insights/diagnosticSettings' || !setting.properties?.workspaceId) continue;
      const scope = String(setting.properties.scope ?? setting.id.replace(/\/providers\/Microsoft\.Insights\/diagnosticSettings\/[^/]+$/i, '')).toLowerCase();
      if (scope !== String(service.id).toLowerCase()) continue;
      if (enablesLog(setting.properties, 'GatewayLlmLogs')) appInsightsStore.writeLogs({ workspace: setting.properties.workspaceId, table: 'ApiManagementGatewayLlmLog', rows: [{ ...row, _ResourceId: String(service.id).toLowerCase() }] });
    }
  }
}

function registeredStorageAccountKey(resourceStore, providerRoute) {
  return resourceStore.listStorageAccountKeys(providerRoute)?.keys?.[0]?.value
    ?? process.env.GLOBALSTACK_AZURE_STORAGE_ACCOUNT_KEY
    // Publicly documented Azurite development key; local-only test value.
    ?? 'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==';
}

function resourceNameFromId(id) {
  return String(id ?? '').split('/').filter(Boolean).at(-1) ?? '';
}

function leafResourceName(name) {
  return String(name ?? '').split('/').filter(Boolean).at(-1) ?? '';
}

function resourceSegments(id) {
  return String(id ?? '').split('/').filter(Boolean);
}

function resourcePath({ subscriptionId, resourceGroupName, providerNamespace, typePath }) {
  return `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroupName}/providers/${providerNamespace}/${typePath}`;
}

function dnsRouteParts(providerRoute) {
  const parts = providerRoute.typePath.split('/');
  return {
    zoneName: parts[1],
    recordType: parts.at(-2),
    recordName: parts.at(-1),
    linkName: parts.at(-1),
  };
}

function cdnTypeParts(typePath) {
  return String(typePath ?? '').split('/');
}

function frontDoorProfileName(typePath) {
  return cdnTypeParts(typePath)[1] ?? null;
}

function resourceIdMatches(a, b) {
  return String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
}

function publicIpRoute({ subscriptionId, resourceGroupName, publicIpName }) {
  return {
    subscriptionId,
    resourceGroupName,
    providerNamespace: 'Microsoft.Network',
    typePath: `publicIPAddresses/${publicIpName}`,
  };
}

function publicIpDetails(resource) {
  const properties = resource?.properties ?? {};
  return {
    ipAddress: properties.ipAddress ?? null,
    fqdn: properties.dnsSettings?.fqdn ?? null,
    hostName: properties.dnsSettings?.fqdn ?? properties.ipAddress ?? null,
  };
}

function frontendPublicIpReferences(resource) {
  return (resource?.properties?.frontendIPConfigurations ?? [])
    .map(config => config?.properties?.publicIPAddress?.id ?? null)
    .filter(Boolean);
}

function referenceName(id, segment) {
  const parts = resourceSegments(id);
  const index = parts.findIndex(part => part.toLowerCase() === String(segment).toLowerCase());
  return index >= 0 ? parts[index + 1] ?? null : null;
}

function originHostFromAppGateway(resource) {
  const pools = resource?.properties?.backendAddressPools ?? [];
  for (const pool of pools) {
    for (const address of pool?.properties?.backendAddresses ?? []) {
      if (address?.fqdn) return address.fqdn;
      if (address?.ipAddress) return address.ipAddress;
    }
  }
  return null;
}

function privateDnsZoneGroupParts(providerRoute) {
  const parts = String(providerRoute?.typePath ?? '').split('/');
  return {
    privateEndpointName: parts[1] ?? null,
    groupName: parts[3] ?? null,
  };
}

function zoneNameFromId(id) {
  const parts = resourceSegments(id);
  const index = parts.findIndex(part => part.toLowerCase() === 'privatednszones');
  return index >= 0 ? parts[index + 1] ?? '' : '';
}

function logAsyncRuntimeFailure(surface, error) {
  console.error('[globalstack:azure-data-plane] async runtime reconciliation failed', {
    surface,
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
}

export function createEmulatorRuntime({ store, appServiceProvisioner, appServiceOptions = {}, cognitiveTokenTrusts = [], localModelsUrl = process.env.GLOBALSTACK_LOCAL_MODELS_URL, nativeFunctionsWorkers = [], nativeFunctionsProvisioner, removeSchedulerResource, nativeContainerAppProvisioner, containerAppTokenTrusts = [], storageTokenTrusts = [], observeQueueTiming, keyVaultTokenTrusts = [], searchTokenTrusts = [],
  apiManagementOptions = {}, resolveEdgeOrigin = null, flow = null, messaging = null, functionsTokenTrusts = containerAppTokenTrusts, azureSqlEngines = null, sqlActive = () => true, redis = null,
  // Per-call limit for the open-model server; CPU-served models under shared load can need several minutes.
  localModelTimeoutMs = 120000, staticWebAppsApiOrigin = process.env.GLOBALSTACK_STATIC_WEB_APPS_API_ORIGIN ?? null, functionsOrigin = null,
  // Limits on Data Factory runs and firewall rules that Azure does not have. For a graded evaluation, where they keep the grader answering.
  evaluationLimits = false,
  // Linux VM containers; null keeps virtual machines metadata-only.
  computeRuntime = dockerWorkloadsEnabled() ? createComputeRuntime() : null,
  // Container group containers; null keeps container groups metadata-only.
  containerGroupRuntime = dockerWorkloadsEnabled() ? createContainerGroupRuntime() : null }) {
  // Containers and networks left by a GlobalStack process that crashed on this host are reclaimed in the background.
  if (dockerWorkloadsEnabled()) reclaimOrphanedWorkloads().catch(() => {});
  const containerAppRouter = createContainerAppRouter({ store, provision: nativeContainerAppProvisioner, trusts: containerAppTokenTrusts, flow });
  const staticWebAppsRouter = createStaticWebAppsRouter({ store, functionsOrigin, apiOrigin: staticWebAppsApiOrigin });
  const registry = createRegistryDistribution(store);
  const storageRouter = createStorageDataPlaneRouter({ store, tokenTrusts: storageTokenTrusts, observeQueueTiming });
  const storageEventDelivery = new StorageEventDelivery({ store, storageRouter, flow });
  storageRouter.onBlobEvent = event => storageEventDelivery.publish(event);
  const appConfigurationRouter = createAppConfigurationRouter();
  const digitalTwinsRouter = createDigitalTwinsRouter();
  const eventGridRouter = createEventGridRouter({ store });
  const functionsRouter = createFunctionsRouter({ nativeWorkers: nativeFunctionsWorkers,
    authorizeNative: createFunctionAppAuthorizer({ store, trusts: functionsTokenTrusts }) });
  const nativeFunctionsLifecycle = nativeFunctionsProvisioner
    ? createNativeFunctionsLifecycle({ router: functionsRouter, provision: nativeFunctionsProvisioner }) : null;
  // A plain-HTTP listener cannot serve httpsOnly apps unless redirects are turned off with GLOBALSTACK_APP_SERVICE_HTTPS_ONLY=0.
  const appServiceRouter = createAppServiceRouter({ store, authorize: createFunctionAppAuthorizer({ store, trusts: functionsTokenTrusts }),
    enforceHttpsOnly: process.env.GLOBALSTACK_APP_SERVICE_HTTPS_ONLY !== '0', ...appServiceOptions });
  const appServiceLifecycle = appServiceProvisioner ? createAppServiceLifecycle({ router: appServiceRouter, provision: appServiceProvisioner }) : null;
  functionsRouter.hostDelegate = appServiceRouter;
  storageEventDelivery.functionsRouter = functionsRouter;
  eventGridRouter.functionsRouter = functionsRouter;
  const eventHubsRouter = createEventHubsRouter();
  storageEventDelivery.eventHubsRouter = eventHubsRouter;
  const iotHubRouter = createIotHubRouter({ eventHubsRouter, storageRouter });
  const serviceDiscoveryRegistry = createServiceDiscoveryRegistry();
  const dnsRegistry = createDnsRegistry({ beforeRead: () => store.settleHeldProvisioning() });
  const networkModel = createNetworkModel();
  const metricStore = createMetricStore();
  const logAnalyticsStore = createLogAnalyticsStore();
  const appInsightsStore = createAppInsightsStore();
  const relationalBackends = createRelationalBackendManager();
  const searchRouter = createSearchRouter({ store, storageRouter, tokenTrusts: searchTokenTrusts, embed: createLocalEmbedder(localModelsUrl) });
  const cognitiveServicesRouter = createCognitiveServicesRouter({ store, modelsUrl: localModelsUrl, trusts: cognitiveTokenTrusts, timeoutMs: localModelTimeoutMs });
  const apiManagementRouter = createApiManagementRouter({ flow,
    metricsSink: record => apiManagementTokenMetric(store, appInsightsStore, record),
    llmLogSink: row => apiManagementLlmLog(store, appInsightsStore, row),
    gatewayLogSink: record => apiManagementGatewayLog(store, appInsightsStore, record),
    // The gateway reaches its external cache publicly, or over Private Link when Redis refuses public traffic.
    cacheReachable: ({ serviceName, cacheResourceId }) => {
      const lower = value => String(value ?? '').toLowerCase();
      const redis = [...store.resources.values()].find(item => lower(item.type) === 'microsoft.cache/redisenterprise' && lower(cacheResourceId).includes(lower(item.id)));
      if (!redis || lower(redis.properties?.publicNetworkAccess) !== 'disabled') return true;
      const gateway = [...store.resources.values()].find(item => lower(item.type) === 'microsoft.apimanagement/service' && lower(item.name) === lower(serviceName));
      return privateLinkPath(store, { callerResourceId: gateway?.id, targetResourceId: redis.id, groupId: 'redisEnterprise',
        hostname: redis.properties?.hostName ?? `${lower(redis.name)}.${lower(redis.location).replace(/\s+/g, '')}.redis.azure.net` }).private;
    },
    ...apiManagementOptions });
  const migrationRunner = createMigrationPlanRunner({ relationalBackends });
  const wafEvaluator = createWafEvaluator({ evaluationLimits });
  const edgeRouter = createEdgeRouter({ wafEvaluator, resolveOrigin: resolveEdgeOrigin, flow });
  const kubernetesRouter = createKubernetesRouter({ edgeRouter, store });
  const activityLogStore = createActivityLogStore({
    onDiagnosticRecord({ workspaceId, tableName, record }) {
      logAnalyticsStore.ingest({
        workspaceName: resourceNameFromId(workspaceId),
        tableName,
        records: [record],
      });
    },
  });
  const keyVaultRouter = createKeyVaultRouter({
    store, tokenTrusts: keyVaultTokenTrusts,
    onSecretSet({ subscriptionId, resourceGroupName, vaultName, secretName, value, contentType, tags, attributes }) {
      if (!subscriptionId || !resourceGroupName) return;
      // The vault holds it already, so the record is counted and not refused.
      store.unrefused(() => store.putResource({
        subscriptionId,
        resourceGroupName,
        providerNamespace: 'Microsoft.KeyVault',
        typePath: `vaults/${vaultName}/secrets/${secretName}`,
        body: {
          properties: {
            value,
            ...(contentType ? { contentType } : {}),
            ...(attributes ? { attributes } : {}),
          },
          ...(tags ? { tags } : {}),
        },
        apiVersion: '2023-07-01',
        capability: capabilityForResourceType('Microsoft.KeyVault/vaults/secrets'),
      }));
    },
    onSecretDelete({ subscriptionId, resourceGroupName, vaultName, secretName }) {
      if (!subscriptionId || !resourceGroupName) return;
      store.deleteResource({
        subscriptionId,
        resourceGroupName,
        providerNamespace: 'Microsoft.KeyVault',
        typePath: `vaults/${vaultName}/secrets/${secretName}`,
      });
    },
    onKeyCreate({ subscriptionId, resourceGroupName, vaultName, keyName, kty, keyOps, keySize, tags }) {
      if (!subscriptionId || !resourceGroupName) return;
      // The vault holds it already, so the record is counted and not refused.
      store.unrefused(() => store.putResource({
        subscriptionId,
        resourceGroupName,
        providerNamespace: 'Microsoft.KeyVault',
        typePath: `vaults/${vaultName}/keys/${keyName}`,
        body: {
          properties: {
            kty,
            keyOps,
            ...(keySize ? { keySize } : {}),
          },
          ...(tags ? { tags } : {}),
        },
        apiVersion: '2023-07-01',
        capability: capabilityForResourceType('Microsoft.KeyVault/vaults/keys'),
      }));
    },
    onKeyDelete({ subscriptionId, resourceGroupName, vaultName, keyName }) {
      if (!subscriptionId || !resourceGroupName) return;
      store.deleteResource({
        subscriptionId,
        resourceGroupName,
        providerNamespace: 'Microsoft.KeyVault',
        typePath: `vaults/${vaultName}/keys/${keyName}`,
      });
    },
  });
  const workflowRunner = createWorkflowRunner();
  const dataFactoryRunner = createDataFactoryRunner({ store, storageRouter, keyVaultRouter, autoSchedule: true, evaluationLimits });

  function reconcilePrivateEndpointDnsZoneGroup({ providerRoute, resource }) {
    const ownerKey = `private-endpoint-zone-group:${String(resource?.id ?? resourcePath(providerRoute)).toLowerCase()}`;
    dnsRegistry.unregisterRecordsByOwner(ownerKey);

    const { privateEndpointName } = privateDnsZoneGroupParts(providerRoute);
    if (!privateEndpointName || !resource) return;

    const privateEndpointRoute = {
      subscriptionId: providerRoute.subscriptionId,
      resourceGroupName: providerRoute.resourceGroupName,
      providerNamespace: 'Microsoft.Network',
      typePath: `privateEndpoints/${privateEndpointName}`,
    };
    const privateEndpoint = store.getResource(privateEndpointRoute);
    const endpointState = networkModel.getPrivateEndpoint(privateEndpoint?.id);
    const serviceId = privateEndpoint?.properties?.privateLinkServiceConnections?.[0]?.properties?.privateLinkServiceId;
    const recordName = resourceNameFromId(serviceId);
    if (!privateEndpoint || !endpointState?.ipAddress || !recordName) return;

    for (const config of resource.properties?.privateDnsZoneConfigs ?? []) {
      const zoneName = zoneNameFromId(config?.properties?.privateDnsZoneId);
      if (!zoneName) continue;
      dnsRegistry.registerRecord({
        zoneName,
        privateZone: true,
        recordType: 'A',
        recordName,
        ownerKey,
        properties: {
          TTL: 60,
          ARecords: [{ ipv4Address: endpointState.ipAddress }],
        },
      });
    }
  }

  function reconcilePrivateEndpointDnsZoneGroupsForEndpoint(providerRoute) {
    const privateEndpointName = providerRoute.typePath.split('/')[1];
    const prefix = `/subscriptions/${providerRoute.subscriptionId}/resourceGroups/${providerRoute.resourceGroupName}/providers/Microsoft.Network/privateEndpoints/${privateEndpointName}/privateDnsZoneGroups/`;
    for (const resource of store.listResources(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
      if (resource.type !== 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups') continue;
      if (!String(resource.id ?? '').toLowerCase().startsWith(prefix.toLowerCase())) continue;
      reconcilePrivateEndpointDnsZoneGroup({
        providerRoute: {
          subscriptionId: providerRoute.subscriptionId,
          resourceGroupName: providerRoute.resourceGroupName,
          providerNamespace: 'Microsoft.Network',
          typePath: `privateEndpoints/${privateEndpointName}/privateDnsZoneGroups/${resource.name.split('/').at(-1)}`,
        },
        resource,
      });
    }
  }

  function emitActivityLog({ providerRoute, resourceType, resource, verb }) {
    if (!providerRoute?.resourceGroupName || !resourceType) return;
    activityLogStore.emit({
      resourceId: resource?.id ?? resourcePath(providerRoute),
      resourceGroup: providerRoute.resourceGroupName,
      operationName: `${resourceType}/${verb}`,
      status: 'Succeeded',
      properties: {
        providerNamespace: providerRoute.providerNamespace,
        typePath: providerRoute.typePath,
      },
    });
  }

  function listCdnResources({ subscriptionId, resourceGroupName, typePath }) {
    return store.listResourcesByType({
      subscriptionId,
      resourceGroupName,
      providerNamespace: 'Microsoft.Cdn',
      typePath,
    });
  }

  function reconcileCdnEndpoint({ subscriptionId, resourceGroupName, profileName, endpointName }) {
    if (!profileName || !endpointName) return;
    const endpointRoute = {
      subscriptionId,
      resourceGroupName,
      providerNamespace: 'Microsoft.Cdn',
      typePath: `profiles/${profileName}/endpoints/${endpointName}`,
    };
    const endpoint = store.getResource(endpointRoute);
    if (!endpoint) {
      edgeRouter.unregisterEndpoint(`${endpointName}.azureedge.net`);
      return;
    }
    edgeRouter.registerEndpoint({
      endpointName,
      hostName: endpoint.properties?.hostName,
      kind: 'cdn',
      enabledState: endpoint.properties?.isCompressionEnabled === false ? 'Enabled' : endpoint.properties?.resourceState ?? 'Enabled',
      origins: endpoint.properties?.origins ?? [],
      isHttpAllowed: endpoint.properties?.isHttpAllowed ?? true,
      isHttpsAllowed: endpoint.properties?.isHttpsAllowed ?? true,
    });
  }

  function reconcileAllCdnEndpoints({ subscriptionId, resourceGroupName, profileName }) {
    if (!profileName) return;
    for (const endpoint of listCdnResources({
      subscriptionId,
      resourceGroupName,
      typePath: `profiles/${profileName}/endpoints`,
    })) {
      reconcileCdnEndpoint({
        subscriptionId,
        resourceGroupName,
        profileName,
        endpointName: leafResourceName(endpoint.name),
      });
    }
  }

  function routeConfigForAfdEndpoint({ subscriptionId, resourceGroupName, profileName, endpointName }) {
    const routes = listCdnResources({
      subscriptionId,
      resourceGroupName,
      typePath: `profiles/${profileName}/afdEndpoints/${endpointName}/routes`,
    });
    const route = routes.find(item => (item.properties?.enabledState ?? 'Enabled') === 'Enabled') ?? routes[0] ?? null;
    let routePatterns = route?.properties?.patternsToMatch ?? [];
    let origins = [];
    const originGroupId = route?.properties?.originGroup?.id ?? route?.properties?.originGroup?.resourceId ?? null;
    if (originGroupId) {
      const parts = resourceSegments(originGroupId);
      const originGroupName = parts[parts.indexOf('originGroups') + 1] ?? null;
      if (originGroupName) {
        origins = listCdnResources({
          subscriptionId,
          resourceGroupName,
          typePath: `profiles/${profileName}/originGroups/${originGroupName}/origins`,
        });
      }
    }

    let wafPolicyId = null;
    let wafPolicyName = null;
    const securityPolicies = listCdnResources({
      subscriptionId,
      resourceGroupName,
      typePath: `profiles/${profileName}/securityPolicies`,
    });
    for (const securityPolicy of securityPolicies) {
      const associations = securityPolicy.properties?.parameters?.associations ?? [];
      const matchedAssociation = associations.find(association =>
        (association.domains ?? []).some(domain => resourceIdMatches(domain.id, endpointRouteId({ subscriptionId, resourceGroupName, profileName, endpointName }))),
      );
      if (!matchedAssociation) continue;
      wafPolicyId = securityPolicy.properties?.parameters?.wafPolicy?.id ?? null;
      wafPolicyName = resourceNameFromId(wafPolicyId);
      if (routePatterns.length === 0 && (matchedAssociation.patternsToMatch ?? []).length > 0) {
        routePatterns = matchedAssociation.patternsToMatch;
      }
      break;
    }
    return { origins, routePatterns, wafPolicyId, wafPolicyName };
  }

  function endpointRouteId({ subscriptionId, resourceGroupName, profileName, endpointName }) {
    return resourcePath({
      subscriptionId,
      resourceGroupName,
      providerNamespace: 'Microsoft.Cdn',
      typePath: `profiles/${profileName}/afdEndpoints/${endpointName}`,
    });
  }

  function reconcileAfdEndpoint({ subscriptionId, resourceGroupName, profileName, endpointName }) {
    if (!profileName || !endpointName) return;
    const endpointRoute = {
      subscriptionId,
      resourceGroupName,
      providerNamespace: 'Microsoft.Cdn',
      typePath: `profiles/${profileName}/afdEndpoints/${endpointName}`,
    };
    const endpoint = store.getResource(endpointRoute);
    if (!endpoint) {
      edgeRouter.unregisterEndpoint(`${endpointName}.azurefd.net`);
      return;
    }
    const { origins, routePatterns, wafPolicyId, wafPolicyName } = routeConfigForAfdEndpoint({
      subscriptionId,
      resourceGroupName,
      profileName,
      endpointName,
    });
    edgeRouter.registerEndpoint({
      endpointName,
      hostName: endpoint.properties?.hostName,
      kind: 'frontdoor',
      enabledState: endpoint.properties?.enabledState ?? 'Enabled',
      origins,
      routePatterns,
      wafPolicyId,
      wafPolicyName,
    });
  }

  function reconcileAllAfdEndpoints({ subscriptionId, resourceGroupName, profileName }) {
    if (!profileName) return;
    for (const endpoint of listCdnResources({
      subscriptionId,
      resourceGroupName,
      typePath: `profiles/${profileName}/afdEndpoints`,
    })) {
      reconcileAfdEndpoint({
        subscriptionId,
        resourceGroupName,
        profileName,
        endpointName: leafResourceName(endpoint.name),
      });
    }
  }

  function reconcileAllFrontDoorProfiles({ subscriptionId, resourceGroupName }) {
    for (const profile of listCdnResources({
      subscriptionId,
      resourceGroupName,
      typePath: 'profiles',
    })) {
      reconcileAllAfdEndpoints({
        subscriptionId,
        resourceGroupName,
        profileName: leafResourceName(profile.name),
      });
    }
  }

  function reconcileApplicationGateway({ subscriptionId, resourceGroupName, gatewayName }) {
    if (!gatewayName) return;
    const gatewayRoute = {
      subscriptionId,
      resourceGroupName,
      providerNamespace: 'Microsoft.Network',
      typePath: `applicationGateways/${gatewayName}`,
    };
    const gateway = store.getResource(gatewayRoute);
    if (!gateway) return;
    const publicIpIds = frontendPublicIpReferences(gateway);
    const originHost = originHostFromAppGateway(gateway);
    const listenerDisabled = (gateway.properties?.httpListeners ?? []).length === 0;
    const wafPolicyId = gateway.properties?.firewallPolicy?.id ?? null;
    const wafPolicyName = resourceNameFromId(wafPolicyId);
    for (const publicIpId of publicIpIds) {
      const publicIpName = referenceName(publicIpId, 'publicIPAddresses');
      if (!publicIpName) continue;
      const publicIp = store.getResource(publicIpRoute({ subscriptionId, resourceGroupName, publicIpName }));
      const publicIpState = publicIpDetails(publicIp);
      if (!publicIpState.hostName) continue;
      edgeRouter.registerEndpoint({
        endpointName: gatewayName,
        hostName: publicIpState.hostName,
        kind: 'application-gateway',
        enabledState: listenerDisabled ? 'Disabled' : 'Enabled',
        origins: originHost
          ? [{
              name: 'backend',
              hostName: originHost,
              httpPort: 80,
              httpsPort: 443,
            }]
          : [],
        routePatterns: ['/*'],
        wafPolicyId,
        wafPolicyName,
      });
    }
  }

  function reconcileAllApplicationGateways({ subscriptionId, resourceGroupName }) {
    for (const gateway of store.listResourcesByType({
      subscriptionId,
      resourceGroupName,
      providerNamespace: 'Microsoft.Network',
      typePath: 'applicationGateways',
    })) {
      reconcileApplicationGateway({
        subscriptionId,
        resourceGroupName,
        gatewayName: leafResourceName(gateway.name),
      });
    }
  }

  function reconcileLoadBalancer({ subscriptionId, resourceGroupName, loadBalancerName }) {
    if (!loadBalancerName) return;
    const loadBalancerRoute = {
      subscriptionId,
      resourceGroupName,
      providerNamespace: 'Microsoft.Network',
      typePath: `loadBalancers/${loadBalancerName}`,
    };
    const loadBalancer = store.getResource(loadBalancerRoute);
    if (!loadBalancer) {
      return;
    }
    const publicIpIds = frontendPublicIpReferences(loadBalancer);
    const backendPoolName = (loadBalancer.properties?.backendAddressPools ?? [])[0]?.name ?? 'backend';
    const probePort = (loadBalancer.properties?.probes ?? [])[0]?.properties?.port ?? 80;
    const hasRule = (loadBalancer.properties?.loadBalancingRules ?? []).length > 0;
    for (const publicIpId of publicIpIds) {
      const publicIpName = referenceName(publicIpId, 'publicIPAddresses');
      if (!publicIpName) continue;
      const publicIp = store.getResource(publicIpRoute({ subscriptionId, resourceGroupName, publicIpName }));
      const publicIpState = publicIpDetails(publicIp);
      if (!publicIpState.hostName) continue;
      edgeRouter.registerEndpoint({
        endpointName: loadBalancerName,
        hostName: publicIpState.hostName,
        kind: 'load-balancer',
        enabledState: hasRule ? 'Enabled' : 'Disabled',
        origins: [{
          name: backendPoolName,
          hostName: `${loadBalancerName}.internal.globalstack`,
          httpPort: probePort,
          httpsPort: probePort,
        }],
        routePatterns: ['/*'],
      });
    }
  }

  function reconcileAllLoadBalancers({ subscriptionId, resourceGroupName }) {
    for (const loadBalancer of store.listResourcesByType({
      subscriptionId,
      resourceGroupName,
      providerNamespace: 'Microsoft.Network',
      typePath: 'loadBalancers',
    })) {
      reconcileLoadBalancer({
        subscriptionId,
        resourceGroupName,
        loadBalancerName: leafResourceName(loadBalancer.name),
      });
    }
  }

  const eventHostTypes = /^microsoft\.(eventgrid\/systemtopics|web\/sites)$/i;
  function syncResource({ store: resourceStore, providerRoute, resourceType, resource, recoveredVault }) {
    emitActivityLog({ providerRoute, resourceType, resource, verb: 'write' });
    if (eventHostTypes.test(resourceType)) storageEventDelivery.cover(resource.id, { ...resource, type: resourceType });
    messaging?.sync({ providerRoute, resource });
    if (redis && /^Microsoft\.Cache\/redis(?:\/firewallRules)?$/i.test(resourceType)) redis.refresh();

    if (resourceType === 'Microsoft.Storage/storageAccounts') {
      storageRouter.registerStorageAccount({
        accountName: resource.name,
        accountKey: registeredStorageAccountKey(resourceStore, providerRoute),
        allowSharedKeyAccess: resource.properties?.allowSharedKeyAccess,
        allowBlobPublicAccess: resource.properties?.allowBlobPublicAccess,
        resourceId: resource.id,
      });
      return;
    }

    if (resourceType === 'Microsoft.Storage/storageAccounts/blobServices') {
      storageRouter.configureBlobService({ accountName: providerRoute.typePath.split('/')[1],
        isVersioningEnabled: resource.properties?.isVersioningEnabled });
      return;
    }

    if (resourceType === 'Microsoft.Storage/storageAccounts/blobServices/containers') {
      const accountName = providerRoute.typePath.split('/')[1];
      const containerName = providerRoute.typePath.split('/').at(-1);
      storageRouter.registerContainer({ accountName, containerName, publicAccess: resource.properties?.publicAccess ?? 'None' });
      return;
    }

    if (resourceType === 'Microsoft.Storage/storageAccounts/fileServices/shares') {
      const [, accountName, , , , shareName] = providerRoute.typePath.split('/');
      storageRouter.registerShare({ accountName, shareName, resourceId: resource.id, properties: resource.properties });
      return;
    }

    if (resourceType === 'Microsoft.Storage/storageAccounts/queueServices/queues') {
      const accountName = providerRoute.typePath.split('/')[1];
      const queueName = providerRoute.typePath.split('/').at(-1);
      storageRouter.registerQueue({ accountName, queueName });
      return;
    }

    if (resourceType === 'Microsoft.Storage/storageAccounts/tableServices/tables') {
      const accountName = providerRoute.typePath.split('/')[1];
      const tableName = providerRoute.typePath.split('/').at(-1);
      storageRouter.registerTable({ accountName, tableName });
      return;
    }

    if (resourceType === 'Microsoft.AppConfiguration/configurationStores') {
      appConfigurationRouter.registerStore({
        id: resource.id,
        storeName: resource.name,
        endpoint: resource.properties?.endpoint,
      });
      return;
    }


    if (resourceType === 'Microsoft.OperationalInsights/workspaces') {
      logAnalyticsStore.registerWorkspace({ workspaceName: resource.name });
      appInsightsStore.registerWorkspace({ resourceId: resource.id, customerId: resource.properties?.customerId, name: resource.name });
      return;
    }

    if (resourceType === 'Microsoft.Insights/components') {
      appInsightsStore.registerComponent({ resourceId: resource.id, name: resource.name, appId: resource.properties?.AppId,
        instrumentationKey: resource.properties?.InstrumentationKey,
        workspace: resource.properties?.WorkspaceResourceId ? { resourceId: resource.properties.WorkspaceResourceId } : null });
      return;
    }

    if (resourceType === 'Microsoft.Insights/diagnosticSettings') {
      activityLogStore.registerDiagnosticSetting({
        settingId: resource.id,
        scope: resource.properties?.scope,
        workspaceId: resource.properties?.workspaceId,
        logs: resource.properties?.logs ?? [],
      });
      return;
    }

    if (resourceType === 'Microsoft.CognitiveServices/accounts') {
      cognitiveServicesRouter.registerAccount({ resourceId: resource.id, kind: resource.kind,
        subdomain: resource.properties?.customSubDomainName ?? resource.name });
      return;
    }

    if (resourceType === 'Microsoft.Search/searchServices') {
      searchRouter.registerService({
        resourceId: resource.id,
        serviceName: resource.name,
        endpoint: resource.properties?.endpoint,
      });
      return;
    }

    if (resourceType === 'Microsoft.ApiManagement/service') {
      apiManagementRouter.registerService({ serviceName: resource.name, gatewayUrl: resource.properties?.gatewayUrl });
      return;
    }

    if (resourceType === 'Microsoft.ApiManagement/service/apis') {
      const parts = providerRoute.typePath.split('/');
      apiManagementRouter.registerApi({ serviceName: parts[1], apiId: parts[3], properties: resource.properties ?? {} });
      return;
    }

    if (apimPolicyTypes.test(resourceType)) {
      apiManagementRouter.registerPolicy({ ...apimPolicyScope(providerRoute.typePath), xml: resource.properties?.value });
      return;
    }

    if (apimChildTypes.test(resourceType)) {
      apiManagementRouter.registerChild({ serviceName: providerRoute.typePath.split('/')[1], typePath: providerRoute.typePath, resourceId: resource.id, properties: resource.properties ?? {} });
      return;
    }

    if (resourceType === 'Microsoft.ApiManagement/service/apis/operations') {
      const parts = providerRoute.typePath.split('/');
      apiManagementRouter.registerOperation({ serviceName: parts[1], apiId: parts[3], operationId: parts[5], properties: resource.properties });
      return;
    }

    if (resourceType === 'Microsoft.DigitalTwins/digitalTwinsInstances') {
      digitalTwinsRouter.registerInstance({
        id: resource.id,
        instanceName: resource.name,
        hostName: resource.properties?.hostName,
        publicNetworkAccess: resource.properties?.publicNetworkAccess,
      });
      return;
    }

    if (resourceType === 'Microsoft.Devices/IotHubs') {
      iotHubRouter.registerHub({
        hubName: resource.name,
        resourceId: resource.id,
        policies: () => resourceStore.listServiceKeys(resource).value,
        hostName: resource.properties?.hostName,
        properties: resource.properties,
      });
      return;
    }

    if (resourceType === 'Microsoft.EventHub/namespaces') {
      eventHubsRouter.registerNamespace({ namespaceName: resource.name, serviceBusEndpoint: resource.properties?.serviceBusEndpoint });
      return;
    }

    if (resourceType === 'Microsoft.EventHub/namespaces/eventhubs') {
      const [, namespaceName, , eventHubName] = providerRoute.typePath.split('/');
      if (!eventHubsRouter.namespaces.has(namespaceName.toLowerCase())) eventHubsRouter.registerNamespace({ namespaceName });
      if (eventHubsRouter.getEventHub(namespaceName, eventHubName).error) {
        eventHubsRouter.registerEventHub({ namespaceName, eventHubName, partitionCount: resource.properties?.partitionIds?.length ?? resource.properties?.partitionCount,
          messageRetentionInDays: resource.properties?.messageRetentionInDays ?? 1 });
      }
      return;
    }

    if (resourceType === 'Microsoft.App/containerApps') {
      containerAppRouter.sync(resource);
      return;
    }

    if (resourceType === 'Microsoft.Web/sites' && isWebAppKind(resource.kind)) {
      nativeFunctionsLifecycle?.remove({ id: resource.id });
      functionsRouter.unregisterApp(resource.name);
      appServiceRouter.register(resource);
      appServiceLifecycle?.sync(resource);
      return removeSchedulerResource?.(resource.id);
    }

    if (resourceType === 'Microsoft.Web/sites/slots') {
      appServiceRouter.register(resource);
      appServiceLifecycle?.sync(resource);
      return;
    }

    if (resourceType === 'Microsoft.Web/sites') {
      if (appServiceRouter.has(resource.id)) { appServiceLifecycle?.remove({ id: resource.id }); appServiceRouter.unregister(resource.id); }
      functionsRouter.registerApp({
        appName: resource.name,
        resourceId: resource.id,
        defaultHostName: resource.properties?.defaultHostName,
        requiresNativeWorker: isNativeFunction(resource),
      });
      nativeFunctionsLifecycle?.sync(resource);
      if (!isNativeFunction(resource)) return removeSchedulerResource?.(resource.id);
      return;
    }

    if (resourceType.startsWith('Microsoft.Sql/servers')
      || resourceType === 'Microsoft.Synapse/workspaces' || resourceType === 'Microsoft.Synapse/workspaces/sqlPools') {
      if (!azureSqlEngines || !sqlActive()) return;
      if (resourceType === 'Microsoft.Synapse/workspaces/sqlPools') {
        if (resource.properties?.status !== 'Online') return;
        const workspaceId = resource.id.toLowerCase().split('/').slice(0, -2).join('/');
        const { sqlAdministratorLogin, sqlAdministratorLoginPassword } = resourceStore.resources.get(workspaceId)?.properties ?? {};
        if (typeof sqlAdministratorLogin !== 'string' || !sqlAdministratorLogin
          || typeof sqlAdministratorLoginPassword !== 'string' || !sqlAdministratorLoginPassword) return;
      }
      void azureSqlEngines.sync(resource).catch(error => logAsyncRuntimeFailure(`azure-sql:${resource.id}`, error));
      return;
    }

    if (resourceType === 'Microsoft.DBforPostgreSQL/flexibleServers') {
      relationalBackends.registerServer({
        engine: 'postgres',
        serverName: resource.name,
        fqdn: resource.properties?.fullyQualifiedDomainName,
        administratorLogin: resource.properties?.administratorLogin ?? null,
        administratorLoginPassword: resource.properties?.administratorLoginPassword ?? null,
      });
      return;
    }

    if (resourceType === 'Microsoft.DBforPostgreSQL/flexibleServers/configurations') {
      const [, serverName, , configurationName] = providerRoute.typePath.split('/');
      if (configurationName.toLowerCase() === 'azure.extensions') {
        void relationalBackends.setExtensionAllowlist({ serverName, value: resource.properties?.value })
          .catch(error => logAsyncRuntimeFailure(`postgres-extensions:${serverName}`, error));
      }
      return;
    }

    if (resourceType === 'Microsoft.DBforPostgreSQL/flexibleServers/databases') {
      const [, serverName, , databaseName] = providerRoute.typePath.split('/');
      void relationalBackends.ensureDatabase({
        engine: 'postgres',
        serverName,
        databaseName,
      }).catch(error => logAsyncRuntimeFailure(`postgres-database:${serverName}/${databaseName}`, error));
      return;
    }

    if (resourceType === 'Microsoft.DBforMySQL/flexibleServers') {
      relationalBackends.registerServer({
        engine: 'mysql',
        serverName: resource.name,
        fqdn: resource.properties?.fullyQualifiedDomainName,
        administratorLogin: resource.properties?.administratorLogin ?? null,
        administratorLoginPassword: resource.properties?.administratorLoginPassword ?? null,
      });
      return;
    }

    if (resourceType === 'Microsoft.DBforMySQL/flexibleServers/databases') {
      const [, serverName, , databaseName] = providerRoute.typePath.split('/');
      void relationalBackends.ensureDatabase({
        engine: 'mysql',
        serverName,
        databaseName,
      }).catch(error => logAsyncRuntimeFailure(`mysql-database:${serverName}/${databaseName}`, error));
      return;
    }

    if (resourceType === 'Microsoft.ContainerService/managedClusters') {
      kubernetesRouter.registerCluster(resource);
      return;
    }

    if (resourceType === 'Microsoft.ContainerService/managedClusters/agentPools') {
      const parentRoute = {
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
        providerNamespace: 'Microsoft.ContainerService',
        typePath: providerRoute.typePath.split('/').slice(0, -2).join('/'),
      };
      const cluster = store.getResource(parentRoute);
      if (cluster) kubernetesRouter.registerCluster(cluster);
      return;
    }

    if (resourceType === 'Microsoft.Web/sites/functions') {
      const [, appName, , functionName] = providerRoute.typePath.split('/');
      functionsRouter.registerFunctionResource({
        appName,
        functionName,
        config: resource.properties?.config ?? {},
      });
      return;
    }

    if (resourceType === 'Microsoft.Logic/workflows') {
      workflowRunner.registerWorkflow({
        workflowName: resource.name,
        properties: resource.properties,
      });
      return;
    }

    if (resourceType === 'Microsoft.DataMigration/services/projects') {
      const [, serviceName, , projectName] = providerRoute.typePath.split('/');
      migrationRunner.registerProject({
        serviceName,
        projectName,
        properties: resource.properties,
      });
      return;
    }

    if (resourceType === 'Microsoft.DataMigration/services/projects/tasks') {
      const [, serviceName, , projectName, , taskName] = providerRoute.typePath.split('/');
      migrationRunner.registerTask({
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
        serviceName,
        projectName,
        taskName,
        properties: resource.properties,
      });
      return;
    }

    if (resourceType === 'Microsoft.EventGrid/topics') {
      const keys = resourceStore.listEventGridTopicKeys(providerRoute);
      const endpoint = resource.properties?.endpoint;
      const host = endpoint ? new URL(endpoint).host : undefined;
      eventGridRouter.registerTopic({
        topicName: resource.name,
        resourceId: resource.id,
        host,
        key1: keys?.key1,
        key2: keys?.key2,
      });
      return;
    }

    if (resourceType === 'Microsoft.EventGrid/eventSubscriptions') {
      eventGridRouter.registerSubscription({
        topicName: resourceNameFromId(resource.properties?.scope),
        subscriptionName: resource.name,
        destination: resource.properties?.destination ?? resource.properties?.deliveryWithResourceIdentity?.destination ?? {},
      });
      return;
    }

    if (resourceType === 'Microsoft.KeyVault/vaults') {
      if (recoveredVault) {
        // In-flight requests must still see a different vault after recovery.
        store.onceKept(() => keyVaultRouter.vaults.set(resource.name.toLowerCase(), { ...recoveredVault }));
        return;
      }
      keyVaultRouter.registerVault({
        vaultName: resource.name,
        vaultUri: resource.properties?.vaultUri,
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
      });
      return;
    }

    if (resourceType === 'Microsoft.KeyVault/vaults/secrets') {
      const [, vaultName, , secretName] = providerRoute.typePath.split('/');
      keyVaultRouter.setSecret({
        vaultName,
        secretName,
        value: resource.properties?.value ?? '',
        contentType: resource.properties?.contentType ?? null,
        tags: resource.tags ?? {},
        attributes: resource.properties?.attributes ?? {},
        emitHook: false,
      });
      return;
    }

    if (resourceType === 'Microsoft.KeyVault/vaults/keys') {
      const [, vaultName, , keyName] = providerRoute.typePath.split('/');
      const vault = keyVaultRouter.vaults.get(vaultName.toLowerCase());
      const name = keyName.toLowerCase();
      const existing = vault?.keys.get(name);
      const kty = resource.properties?.kty ?? 'RSA', keySize = resource.properties?.keySize ?? 2048;
      const keyOps = resource.properties?.keyOps ?? ['encrypt', 'decrypt'], tags = resource.tags ?? {};
      if (existing && existing.kty === kty && existing.keySize === keySize && !vault.certificates.has(name)) {
        Object.assign(existing, { keyOps, tags });
      } else {
        keyVaultRouter.createKey({ vaultName, keyName, kty, keyOps, keySize, tags, emitHook: false });
      }
      return;
    }

    if (resourceType === 'Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies'
      || resourceType === 'Microsoft.Network/FrontDoorWebApplicationFirewallPolicies') {
      const policyId = resourcePath({
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
        providerNamespace: 'Microsoft.Network',
        typePath: providerRoute.typePath,
      });
      wafEvaluator.registerPolicy({
        policyId,
        policyName: resource.name,
        policyType: resourceType === 'Microsoft.Network/FrontDoorWebApplicationFirewallPolicies' ? 'frontdoor' : 'application-gateway',
        properties: resource.properties ?? {},
      });
      if (resourceType === 'Microsoft.Network/FrontDoorWebApplicationFirewallPolicies') {
        reconcileAllFrontDoorProfiles({
          subscriptionId: providerRoute.subscriptionId,
          resourceGroupName: providerRoute.resourceGroupName,
        });
      }
      return;
    }

    if (resourceType === 'Microsoft.Cdn/profiles/endpoints') {
      reconcileCdnEndpoint({
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
        profileName: frontDoorProfileName(providerRoute.typePath),
        endpointName: leafResourceName(resource.name),
      });
      return;
    }

    if (resourceType === 'Microsoft.Cdn/profiles/afdEndpoints') {
      reconcileAfdEndpoint({
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
        profileName: frontDoorProfileName(providerRoute.typePath),
        endpointName: leafResourceName(resource.name),
      });
      return;
    }

    if (resourceType === 'Microsoft.Cdn/profiles/originGroups/origins'
      || resourceType === 'Microsoft.Cdn/profiles/afdEndpoints/routes'
      || resourceType === 'Microsoft.Cdn/profiles/securityPolicies') {
      reconcileAllAfdEndpoints({
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
        profileName: frontDoorProfileName(providerRoute.typePath),
      });
      return;
    }

    if (resourceType === 'Microsoft.Network/virtualNetworks') {
      networkModel.registerVirtualNetwork(resource);
      return;
    }

    if (resourceType === 'Microsoft.Network/virtualNetworks/subnets') {
      networkModel.registerSubnet(resource);
      return;
    }

    if (resourceType === 'Microsoft.Network/publicIPAddresses') {
      reconcileAllApplicationGateways({
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
      });
      reconcileAllLoadBalancers({
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
      });
      return;
    }

    if (resourceType === 'Microsoft.Network/applicationGateways') {
      reconcileApplicationGateway({
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
        gatewayName: leafResourceName(resource.name),
      });
      return;
    }

    if (resourceType === 'Microsoft.Network/loadBalancers' || resourceType === 'Microsoft.Network/loadBalancers/loadBalancingRules') {
      reconcileLoadBalancer({
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
        loadBalancerName: resourceType === 'Microsoft.Network/loadBalancers' ? leafResourceName(resource.name) : providerRoute.typePath.split('/')[1],
      });
      return;
    }

    if (resourceType === 'Microsoft.Network/privateEndpoints') {
      networkModel.registerPrivateEndpoint(resource);
      reconcilePrivateEndpointDnsZoneGroupsForEndpoint(providerRoute);
      return;
    }

    if (resourceType === 'Microsoft.Network/dnsZones') {
      dnsRegistry.registerZone({ zoneName: resource.name, privateZone: false });
      return;
    }

    if (resourceType === 'Microsoft.Network/privateDnsZones') {
      dnsRegistry.registerZone({ zoneName: resource.name, privateZone: true });
      return;
    }

    if (resourceType.startsWith('Microsoft.Network/dnsZones/') || resourceType.startsWith('Microsoft.Network/privateDnsZones/')) {
      const privateZone = resourceType.startsWith('Microsoft.Network/privateDnsZones/');
      const { zoneName, recordType, recordName, linkName } = dnsRouteParts(providerRoute);
      if (resourceType === 'Microsoft.Network/privateDnsZones/virtualNetworkLinks') {
        dnsRegistry.registerVirtualNetworkLink({
          zoneName,
          linkName,
          vnetId: resource.properties?.virtualNetwork?.id,
          registrationEnabled: resource.properties?.registrationEnabled,
        });
        return;
      }
      dnsRegistry.registerRecord({
        zoneName,
        privateZone,
        recordType,
        recordName,
        properties: resource.properties ?? {},
      });
      return;
    }

    if (resourceType === 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups') {
      reconcilePrivateEndpointDnsZoneGroup({ providerRoute, resource });
      return;
    }

    if (resourceType === 'Microsoft.Insights/actionGroups') {
      metricStore.registerActionGroup(resource);
      return;
    }

    if (resourceType === 'Microsoft.Insights/metricAlerts') {
      metricStore.registerMetricAlert(resource);
      return;
    }
  }

  function unsyncResource({ providerRoute, resourceType, resource }) {
    registry.remove(resource);
    emitActivityLog({ providerRoute, resourceType, resource, verb: 'delete' });
    if (eventHostTypes.test(resourceType)) storageEventDelivery.cover(resource?.id ?? resourcePath(providerRoute));
    messaging?.unsync({ providerRoute, resource });
    if (redis && resourceType === 'Microsoft.Cache/redis') {
      return redis.remove(resource?.id ?? resourcePath(providerRoute))
        .catch(error => logAsyncRuntimeFailure(`drop-redis:${resourcePath(providerRoute)}`, error));
    }
    if (redis && resourceType === 'Microsoft.Cache/redis/firewallRules') redis.refresh();

    if (resourceType === 'Microsoft.Storage/storageAccounts') {
      storageRouter.unregisterStorageAccount(resource?.name ?? providerRoute.typePath.split('/')[1]);
      return;
    }

    if (resourceType === 'Microsoft.Storage/storageAccounts/blobServices/containers') {
      storageRouter.unregisterContainer({
        accountName: providerRoute.typePath.split('/')[1],
        containerName: providerRoute.typePath.split('/').at(-1),
      });
      return;
    }

    if (resourceType === 'Microsoft.Storage/storageAccounts/fileServices/shares') {
      const [, accountName, , , , shareName] = providerRoute.typePath.split('/');
      storageRouter.unregisterShare({ accountName, shareName });
      return;
    }

    if (resourceType === 'Microsoft.Storage/storageAccounts/queueServices/queues') {
      storageRouter.unregisterQueue({
        accountName: providerRoute.typePath.split('/')[1],
        queueName: providerRoute.typePath.split('/').at(-1),
      });
      return;
    }

    if (resourceType === 'Microsoft.Storage/storageAccounts/tableServices/tables') {
      storageRouter.unregisterTable({
        accountName: providerRoute.typePath.split('/')[1],
        tableName: providerRoute.typePath.split('/').at(-1),
      });
      return;
    }

    if (resourceType === 'Microsoft.AppConfiguration/configurationStores') {
      appConfigurationRouter.unregisterStore(resource?.name ?? providerRoute.typePath.split('/')[1]);
      return;
    }

    if (resourceType === 'Microsoft.OperationalInsights/workspaces') {
      logAnalyticsStore.unregisterWorkspace({ workspaceName: resource?.name ?? providerRoute.typePath.split('/')[1] });
      if (resource) appInsightsStore.unregisterWorkspace({ resourceId: resource.id, customerId: resource.properties?.customerId, name: resource.name });
      return;
    }

    if (resourceType === 'Microsoft.Insights/components') {
      appInsightsStore.unregisterComponent({ resourceId: resource?.id ?? resourcePath(providerRoute) });
      return;
    }

    if (resourceType === 'Microsoft.Insights/diagnosticSettings') {
      activityLogStore.unregisterDiagnosticSetting(resource?.id ?? resourcePath(providerRoute));
      return;
    }

    if (resourceType === 'Microsoft.CognitiveServices/accounts') {
      cognitiveServicesRouter.unregisterAccount(resource?.id ?? resourcePath(providerRoute));
      return;
    }

    if (resourceType === 'Microsoft.Search/searchServices') {
      searchRouter.unregisterService(resource?.name ?? providerRoute.typePath.split('/')[1]);
      return;
    }

    if (resourceType === 'Microsoft.ApiManagement/service') {
      apiManagementRouter.unregisterService(resource?.name ?? providerRoute.typePath.split('/')[1]);
      return;
    }

    if (resourceType === 'Microsoft.ApiManagement/service/apis') {
      const parts = providerRoute.typePath.split('/');
      apiManagementRouter.unregisterApi({ serviceName: parts[1], apiId: parts[3] });
      return;
    }

    if (apimPolicyTypes.test(resourceType)) {
      apiManagementRouter.unregisterPolicy(apimPolicyScope(providerRoute.typePath));
      return;
    }

    if (apimChildTypes.test(resourceType)) {
      apiManagementRouter.unregisterChild({ serviceName: providerRoute.typePath.split('/')[1], typePath: providerRoute.typePath });
      return;
    }

    if (resourceType === 'Microsoft.ApiManagement/service/apis/operations') {
      const parts = providerRoute.typePath.split('/');
      apiManagementRouter.unregisterOperation({ serviceName: parts[1], apiId: parts[3], operationId: parts[5] });
      return;
    }

    if (resourceType === 'Microsoft.DigitalTwins/digitalTwinsInstances') {
      digitalTwinsRouter.unregisterInstance(resource.id);
      return;
    }

    if (resourceType === 'Microsoft.Devices/IotHubs') {
      iotHubRouter.unregisterHub(resource?.name ?? providerRoute.typePath.split('/')[1]);
      return;
    }

    if (resourceType === 'Microsoft.EventHub/namespaces') {
      eventHubsRouter.unregisterNamespace(resource?.name ?? providerRoute.typePath.split('/')[1]);
      return;
    }

    if (resourceType === 'Microsoft.EventHub/namespaces/eventhubs') {
      const [, namespaceName, , eventHubName] = providerRoute.typePath.split('/');
      eventHubsRouter.unregisterEventHub({ namespaceName, eventHubName });
      return;
    }

    if (resourceType === 'Microsoft.App/containerApps') {
      containerAppRouter.remove({ id: resource?.id ?? resourcePath(providerRoute) });
      return;
    }

    if (/^Microsoft\.Web\/staticSites(\/builds)?$/i.test(resourceType)) {
      staticWebAppsRouter.remove(resource);
      return;
    }

    if (['Microsoft.Web/sites', 'Microsoft.Web/sites/slots'].includes(resourceType) && appServiceRouter.has(resource?.id ?? resourcePath(providerRoute))) {
      const id = resource?.id ?? resourcePath(providerRoute);
      // Stop and restart remove the worker while the record stays; deletion also drops content and slots.
      if (store.resources.has(id.toLowerCase())) { appServiceLifecycle?.remove({ id }); return; }
      for (const target of [id, ...appServiceRouter.slotsOf(id)]) { appServiceLifecycle?.remove({ id: target }); appServiceRouter.unregister(target); }
      return;
    }

    if (resourceType === 'Microsoft.Web/sites') {
      nativeFunctionsLifecycle?.remove({ id: resource?.id ?? resourcePath(providerRoute) });
      functionsRouter.unregisterApp(resource?.name ?? providerRoute.typePath.split('/')[1]);
      return;
    }

    if (resourceType.startsWith('Microsoft.Sql/servers')
      || resourceType === 'Microsoft.Synapse/workspaces' || resourceType === 'Microsoft.Synapse/workspaces/sqlPools') {
      const pending = azureSqlEngines?.unsync({ type: resourceType, id: resource?.id ?? resourcePath(providerRoute) })
        .catch(error => logAsyncRuntimeFailure(`drop-azure-sql:${resourcePath(providerRoute)}`, error));
      if (store.stateReplacements) return pending;
      return;
    }

    if (resourceType === 'Microsoft.DBforPostgreSQL/flexibleServers') {
      relationalBackends.unregisterServer({
        engine: 'postgres',
        serverName: resource?.name ?? providerRoute.typePath.split('/')[1],
        fqdn: resource?.properties?.fullyQualifiedDomainName ?? null,
      });
      return;
    }

    if (resourceType === 'Microsoft.DBforPostgreSQL/flexibleServers/databases') {
      const [, serverName, , databaseName] = providerRoute.typePath.split('/');
      void relationalBackends.dropDatabase({
        engine: 'postgres',
        serverName,
        databaseName,
      }).catch(error => logAsyncRuntimeFailure(`drop-postgres-database:${serverName}/${databaseName}`, error));
      return;
    }

    if (resourceType === 'Microsoft.DBforMySQL/flexibleServers') {
      relationalBackends.unregisterServer({
        engine: 'mysql',
        serverName: resource?.name ?? providerRoute.typePath.split('/')[1],
        fqdn: resource?.properties?.fullyQualifiedDomainName ?? null,
      });
      return;
    }

    if (resourceType === 'Microsoft.DBforMySQL/flexibleServers/databases') {
      const [, serverName, , databaseName] = providerRoute.typePath.split('/');
      void relationalBackends.dropDatabase({
        engine: 'mysql',
        serverName,
        databaseName,
      }).catch(error => logAsyncRuntimeFailure(`drop-mysql-database:${serverName}/${databaseName}`, error));
      return;
    }

    if (resourceType === 'Microsoft.ContainerService/managedClusters') {
      kubernetesRouter.unregisterCluster(resource ?? providerRoute.typePath.split('/')[1]);
      return;
    }

    if (resourceType === 'Microsoft.ContainerService/managedClusters/agentPools') {
      const parentRoute = {
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
        providerNamespace: 'Microsoft.ContainerService',
        typePath: providerRoute.typePath.split('/').slice(0, -2).join('/'),
      };
      const cluster = store.getResource(parentRoute);
      if (cluster) kubernetesRouter.registerCluster(cluster);
      return;
    }

    if (resourceType === 'Microsoft.Web/sites/functions') {
      const [, appName, , functionName] = providerRoute.typePath.split('/');
      functionsRouter.unregisterFunctionResource({
        appName,
        functionName,
        config: resource?.properties?.config ?? {},
      });
      return;
    }

    if (resourceType === 'Microsoft.Logic/workflows') {
      workflowRunner.unregisterWorkflow(resource?.name ?? providerRoute.typePath.split('/')[1]);
      return;
    }

    if (resourceType === 'Microsoft.DataMigration/services/projects') {
      const [, serviceName, , projectName] = providerRoute.typePath.split('/');
      migrationRunner.unregisterProject({
        serviceName,
        projectName,
      });
      return;
    }

    if (resourceType === 'Microsoft.DataMigration/services/projects/tasks') {
      const [, serviceName, , projectName, , taskName] = providerRoute.typePath.split('/');
      migrationRunner.unregisterTask({
        serviceName,
        projectName,
        taskName,
      });
      return;
    }

    if (resourceType === 'Microsoft.EventGrid/topics') {
      eventGridRouter.unregisterTopic(resource?.name ?? providerRoute.typePath.split('/')[1]);
      return;
    }

    if (resourceType === 'Microsoft.EventGrid/eventSubscriptions') {
      eventGridRouter.unregisterSubscription({
        topicName: resourceNameFromId(resource?.properties?.scope),
        subscriptionName: resource?.name ?? providerRoute.typePath.split('/').at(-1),
      });
      return;
    }

    if (resourceType === 'Microsoft.KeyVault/vaults') {
      const name = (resource?.name ?? providerRoute.typePath.split('/')[1]).toLowerCase();
      const recovery = store.vaultRecovery.get(store.deletedVaults.get(name));
      if (recovery) recovery.vault = keyVaultRouter.vaults.get(name);
      keyVaultRouter.unregisterVault(name);
      return;
    }

    if (resourceType === 'Microsoft.KeyVault/vaults/secrets') {
      const [, vaultName, , secretName] = providerRoute.typePath.split('/');
      if (!store.deletedVaults.has(vaultName.toLowerCase())) keyVaultRouter.removeSecret({ vaultName, secretName });
      return;
    }

    if (resourceType === 'Microsoft.KeyVault/vaults/keys') {
      const [, vaultName, , keyName] = providerRoute.typePath.split('/');
      if (!store.deletedVaults.has(vaultName.toLowerCase())) keyVaultRouter.removeKey({ vaultName, keyName });
      return;
    }

    if (resourceType === 'Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies'
      || resourceType === 'Microsoft.Network/FrontDoorWebApplicationFirewallPolicies') {
      const policyId = resourcePath({
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
        providerNamespace: 'Microsoft.Network',
        typePath: providerRoute.typePath,
      });
      wafEvaluator.unregisterPolicy(policyId);
      wafEvaluator.unregisterPolicy(resource?.name ?? providerRoute.typePath.split('/')[1]);
      if (resourceType === 'Microsoft.Network/FrontDoorWebApplicationFirewallPolicies') {
        reconcileAllFrontDoorProfiles({
          subscriptionId: providerRoute.subscriptionId,
          resourceGroupName: providerRoute.resourceGroupName,
        });
      }
      return;
    }

    if (resourceType === 'Microsoft.Cdn/profiles/endpoints') {
      edgeRouter.unregisterEndpoint(resource?.properties?.hostName ?? `${providerRoute.typePath.split('/').at(-1)}.azureedge.net`);
      reconcileAllCdnEndpoints({
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
        profileName: frontDoorProfileName(providerRoute.typePath),
      });
      return;
    }

    if (resourceType === 'Microsoft.Cdn/profiles/afdEndpoints') {
      edgeRouter.unregisterEndpoint(resource?.properties?.hostName ?? `${providerRoute.typePath.split('/').at(-1)}.azurefd.net`);
      reconcileAllAfdEndpoints({
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
        profileName: frontDoorProfileName(providerRoute.typePath),
      });
      return;
    }

    if (resourceType === 'Microsoft.Cdn/profiles/originGroups/origins'
      || resourceType === 'Microsoft.Cdn/profiles/afdEndpoints/routes'
      || resourceType === 'Microsoft.Cdn/profiles/securityPolicies') {
      reconcileAllAfdEndpoints({
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
        profileName: frontDoorProfileName(providerRoute.typePath),
      });
      return;
    }

    if (resourceType === 'Microsoft.Network/virtualNetworks') {
      networkModel.unregisterVirtualNetwork(resource ?? providerRoute.typePath.split('/')[1]);
      return;
    }

    if (resourceType === 'Microsoft.Network/virtualNetworks/subnets') {
      networkModel.unregisterSubnet(resource ?? providerRoute.typePath.split('/').at(-1));
      return;
    }

    if (resourceType === 'Microsoft.Network/publicIPAddresses') {
      const publicIpState = publicIpDetails(resource);
      if (publicIpState.hostName) edgeRouter.unregisterEndpoint(publicIpState.hostName);
      reconcileAllApplicationGateways({
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
      });
      reconcileAllLoadBalancers({
        subscriptionId: providerRoute.subscriptionId,
        resourceGroupName: providerRoute.resourceGroupName,
      });
      return;
    }

    if (resourceType === 'Microsoft.Network/applicationGateways') {
      const publicIpIds = frontendPublicIpReferences(resource);
      for (const publicIpId of publicIpIds) {
        const publicIpName = referenceName(publicIpId, 'publicIPAddresses');
        if (!publicIpName) continue;
        const publicIp = store.getResource(publicIpRoute({
          subscriptionId: providerRoute.subscriptionId,
          resourceGroupName: providerRoute.resourceGroupName,
          publicIpName,
        }));
        const publicIpState = publicIpDetails(publicIp);
        if (publicIpState.hostName) edgeRouter.unregisterEndpoint(publicIpState.hostName);
      }
      return;
    }

    if (resourceType === 'Microsoft.Network/loadBalancers/loadBalancingRules') {
      reconcileLoadBalancer({ ...providerRoute, loadBalancerName: providerRoute.typePath.split('/')[1] });
      return;
    }

    if (resourceType === 'Microsoft.Network/loadBalancers') {
      const publicIpIds = frontendPublicIpReferences(resource);
      for (const publicIpId of publicIpIds) {
        const publicIpName = referenceName(publicIpId, 'publicIPAddresses');
        if (!publicIpName) continue;
        const publicIp = store.getResource(publicIpRoute({
          subscriptionId: providerRoute.subscriptionId,
          resourceGroupName: providerRoute.resourceGroupName,
          publicIpName,
        }));
        const publicIpState = publicIpDetails(publicIp);
        if (publicIpState.hostName) edgeRouter.unregisterEndpoint(publicIpState.hostName);
      }
      return;
    }

    if (resourceType === 'Microsoft.Network/privateEndpoints') {
      networkModel.unregisterPrivateEndpoint(resource ?? providerRoute.typePath.split('/')[1]);
      reconcilePrivateEndpointDnsZoneGroupsForEndpoint(providerRoute);
      return;
    }

    if (resourceType === 'Microsoft.Network/dnsZones') {
      dnsRegistry.unregisterZone({ zoneName: resource?.name ?? providerRoute.typePath.split('/')[1], privateZone: false });
      return;
    }

    if (resourceType === 'Microsoft.Network/privateDnsZones') {
      dnsRegistry.unregisterZone({ zoneName: resource?.name ?? providerRoute.typePath.split('/')[1], privateZone: true });
      return;
    }

    if (resourceType.startsWith('Microsoft.Network/dnsZones/') || resourceType.startsWith('Microsoft.Network/privateDnsZones/')) {
      const privateZone = resourceType.startsWith('Microsoft.Network/privateDnsZones/');
      const { zoneName, recordType, recordName, linkName } = dnsRouteParts(providerRoute);
      if (resourceType === 'Microsoft.Network/privateDnsZones/virtualNetworkLinks') {
        dnsRegistry.unregisterVirtualNetworkLink({ zoneName, linkName });
        return;
      }
      dnsRegistry.unregisterRecord({
        zoneName,
        privateZone,
        recordType,
        recordName,
      });
      return;
    }

    if (resourceType === 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups') {
      dnsRegistry.unregisterRecordsByOwner(`private-endpoint-zone-group:${String(resource?.id ?? resourcePath(providerRoute)).toLowerCase()}`);
      return;
    }

    if (resourceType === 'Microsoft.Insights/actionGroups') {
      metricStore.unregisterActionGroup(resource ?? providerRoute.typePath.split('/')[1]);
      return;
    }

    if (resourceType === 'Microsoft.Insights/metricAlerts') {
      metricStore.unregisterMetricAlert(resource ?? providerRoute.typePath.split('/')[1]);
    }
  }

  async function dispose() {
    storageEventDelivery.dispose();
    dataFactoryRunner.dispose();
    workflowRunner.dispose();
    eventGridRouter.disposed = true;
    const results = await Promise.allSettled([
      Promise.resolve().then(() => kubernetesRouter.dispose?.()),
      Promise.resolve().then(() => nativeFunctionsLifecycle?.dispose()),
      Promise.resolve().then(() => appServiceLifecycle?.dispose()),
      Promise.resolve().then(() => containerAppRouter.dispose()),
      Promise.resolve().then(() => computeRuntime?.dispose()),
      Promise.resolve().then(() => containerGroupRuntime?.dispose()),
      Promise.resolve().then(() => messaging?.dispose()),
      Promise.resolve().then(() => azureSqlEngines?.dispose()),
      Promise.resolve().then(() => redis?.dispose()),
    ]);
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, 'Runtime cleanup is incomplete');
  }

  return {
    nativeFunctionsLifecycle,
    appServiceRouter,
    appServiceLifecycle,
    computeRuntime,
    containerGroupRuntime,
    containerAppRouter,
    staticWebAppsRouter,
    storageRouter,
    storageEventDelivery,
    appConfigurationRouter,
    digitalTwinsRouter,
    eventGridRouter,
    edgeRouter,
    functionsRouter,
    iotHubRouter,
    eventHubsRouter,
    messaging,
    kubernetesRouter,
    keyVaultRouter,
    registry,
    workflowRunner,
    dataFactoryRunner,
    migrationRunner,
    relationalBackends,
    serviceDiscoveryRegistry,
    activityLogStore,
    flow,
    logAnalyticsStore,
    appInsightsStore,
    searchRouter,
    cognitiveServicesRouter,
    apiManagementRouter,
    dnsRegistry,
    networkModel,
    metricStore,
    wafEvaluator,
    syncResource,
    unsyncResource,
    dispose,
  };
}
