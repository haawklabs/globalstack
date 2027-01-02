import { sendArmInMemory } from './arm-memory-transport.mjs';
import { roleGuid } from './role-permissions.mjs';
import { isRole, storedId } from './server-support.mjs';
import { sqlAudit, validAudit, validVirtualNetworkRule, databaseSettings, normalizedSettingProperties, databaseSettingProperties, databaseSetting, validDatabaseSettingName } from './sql-database-settings.mjs';
import { lockedOperation, managementLock } from './management-locks.mjs';
import { deploymentPreviews, isPrivateSiteConfig, previewRefusal, privateSiteConfigMessage } from './deployment-preview.mjs';
import { deploymentQueue } from './deployment-queue.mjs';
import { exceededTemplateLimit, isTemplateLimit, passing, rememberingLookup, startTemplateWrites, withRemediationMeter, withRequestBudget, withTemplateMeter, writtenPart } from './arm-expression-meter.mjs';
import { rememberDeployment, recoveryName, recoveryTarget, recoveryLimit } from './deployment-recovery.mjs';
import { createContract } from './create-contract.mjs';
import { readFileSync } from 'node:fs';
import { cognitiveAccountKinds, cognitiveModel, deploymentModel, deploymentModelNotSupported } from '../../core/src/cognitive-models.mjs';
import { webApplicationSettingsListRoute, webApplicationSettingsDictionary } from './web-application-settings.mjs';
import { validateEgressMutation, rejectAttachedEgressDeletion, rejectExternalEgressReferences, withNatGatewaySubnets } from './nat-gateway-validation.mjs';
import { validateContainerEnvironment } from './container-environment-validation.mjs';
import { createServer, STATUS_CODES } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { URL } from 'node:url';
import { supportedCapabilities, capabilityForResourceType, officialEmulatorOptions, tier1Capabilities, tier2Capabilities } from '../../core/src/azure-tier1-capabilities.mjs';
import { buildHybridCoverage, summarizeCapability } from '../../core/src/hybrid-coverage.mjs';
import { issueSas } from '../../core/src/storage-sas.mjs';
import { ResourceStore, appSecretMetadata, balancerCollections, loadBalancerEntry, listKeysResultForResourceId, zonalNetworkTypes } from '../../core/src/resource-store.mjs';
import { globalstackVersion } from '../../core/src/version.mjs';
import { withHostAllowlist } from '../../core/src/host-allowlist.mjs';
import { keyVaultEndpointSuffixFor } from '../../core/src/key-vault-endpoints.mjs';
import { loopbackStorageSuffix, storageEndpointSuffix as configuredStorageEndpointSuffix, storageEndpointSuffixFor } from '../../core/src/storage-endpoints.mjs';
import { unknownStorageProperties } from './storage-property-schema.mjs';
import { missingDatabaseParent } from './database-child-reads.mjs';
import { acceptsApiVersion, azureResourceType, unsupportedResourceTypeVersion, validateAgainstProviderMetadata } from './provider-metadata.mjs';
import { createArmResponseReplacer, readableCertificates, resourceResponse, withStoredWriteOnly, writeOnlyProperties, readableResource, withoutClusterCredentials, withoutGatewaySecrets, withoutStorageAndClusterSecrets, withoutPreviewSiteLogSecrets } from './arm-response.mjs';
import { deploymentParameterValues, recordStepBodies, secretDeclarations } from './deployment-evidence.mjs';
import { builtinRoleDefinition, listRoleDefinitions } from './builtin-role-definitions.mjs';
import { accessPoliciesNotReadable, accessPoliciesOperationNotPermitted, deletedVaultConflict, deletedVaultResponse, recoversVault, nothingToRecover, softDeleteVault, collectVaultChild, updatedAccessPolicies, missingVaultForRead, isVaultNameCheck, vaultNameAvailability, vaultNameTakenMessage } from './key-vault-management.mjs';
import { validateStorageSystemSubscription, validateSystemTopic } from '../../core/src/event-grid-storage-contract.mjs';
import { single as graphEntity } from '../../azure-data-plane/src/entra-graph.mjs';
import { deterministicFunctionKey, deterministicHostKey } from '../../azure-data-plane/src/functions-router.mjs';
import { compilePolicy, PolicyError, policyValidationError } from '../../azure-data-plane/src/apim-policy.mjs';
import { apimSubscriptionKeys } from '../../azure-data-plane/src/apim-subscriptions.mjs';
import { urlTemplateLimit } from '../../azure-data-plane/src/api-management-router.mjs';
import { createActivityLog } from './activity-log.mjs';
import { armRequestAction, armRequestPath, createArmAuthorizer, filteredListScope, isTenantRead } from './arm-authorization.mjs';
import { copyPreviewPolicies, createPolicyEngine, isPolicyResourceType, policyCollection, policyLimitCode } from './azure-policy.mjs';
import { emptyObject, envelopedError, invalidResourceLocation, locationRequired, validateMonitorEnvelope } from './provider-validation-support.mjs';
import { canonicalResourceId } from '../../core/src/resource-type-names.mjs';
import { markDnsDeletion, publicDnsRead } from './public-dns.mjs';
import { validateNamespaceSku, validateServerSku } from './sku-validation.mjs';
import { isFunctionAppKind, acceptsDeleteMissing, capturedProviderValidation, roleDefinitionProblem, capturedPutMissingParent, defaultStorageService, storageServiceUpdate, missingStorageDelete, storageAccountNotProvisioned, patchableStorageBooleans, storagePostDeleteNotFound, validateAzureFilesPayload, checksResourceEnvelope, validateKeyVaultName, validateResourceInputs, validateShareWrite } from './provider-validation.mjs';
import { validateBasicMessaging } from './service-bus-basic.mjs';
import { computeAvailabilityCheck } from './compute-availability.mjs';
import { regionName, registryError, replicationType, validateDeployment, validateRegistryChild, webhookType } from './deployment-validation.mjs';
import { handleSiteSettingsArm, sitePublishProfile } from './app-service-site-settings.mjs';
import { cosmosThroughputResponse, cosmosThroughputTypes, ownThroughput } from './cosmos-throughput.mjs';
import { checkPath, handleStateRequest } from './state-endpoint.mjs';
import { handleCallsRequest } from './calls-endpoint.mjs';
import { preflightReport } from './deployment-preflight.mjs';
import { securityFindings } from '../../core/src/security-rules.mjs';
import { handleScopeTags } from './resource-tags.mjs';
import { standardEventHubWrite } from './event-hub-write.mjs';
import { eventHubsListKeysResponse } from './event-hubs-keys.mjs';
import { isWebAppKind } from '../../core/src/app-service-sites.mjs';
import { applyWebAppConfigWrite, handleWebAppArm, planIsLinux, prepareSlotPut, preserveSiteSettings, serverFarmFor, siteNameAvailability, validateSiteSettings, withKeptSettings, withoutKeptSecrets, withoutKeptSettings } from './app-service-web-apps.mjs';
import { validateSearchServiceName } from './search-validation.mjs';
import { handleStaticSiteRequest, isStaticSiteType, putStaticSiteResource } from './static-web-apps-arm.mjs';
import { createComputeControlPlane } from './compute-control-plane.mjs';
import { createNetworkSecurityPlane, withConnectionStates } from './network-security-arm.mjs';
import { createContainerGroupPlane } from './container-instance-arm.mjs';
import { claimDatabricksManagedResourceGroup, prepareDatabricksPut, releaseDatabricksManagedResourceGroup } from './databricks-validation.mjs';
import { handleDataFactoryRequest, prepareDataFactoryPut } from './data-factory-arm.mjs';
import {
  authorizeRequest,
  apiManagementProductApiLinkedApiRoute,
  azureEnvironmentMetadata,
  azureNotFoundFor,
  exactCapabilityForResourceType,
  eventGridTopicListKeysRoute,
  resourceListActionRoute,
  cognitiveServicesAccountListKeysRoute,
  searchServiceKeyRoute,
  deploymentProgress, expandDeploymentTemplate, refuseLinks, operationId, missingSiteKind, storedResourceType, parameterTypeMatches,
  finishArmValue,
  facadeOrigin,
  isCollectionRoute,
  lowerSegments,
  nearestCapabilityParentRoute, parentRoute,
  normalizeProviderRoute,
  openIdConfiguration,
  parseProviderRoute,
  parseResourceGroupRoute,
  parseResourceGroupDeploymentRoute,
  parseSubscriptionDeploymentRoute,
  providerNamespace,
  invalidNamespace,
  providerNamespaces,
  localIdentity,
  isPublicRoute as isPublicArmRoute,
  providerOperations,
  activeSubscriptionId,
  providerRouteFromResourceId,
  readBody,
  scopedDiagnosticSettingsRoute,
  scopedEventGridEventSubscriptionRoute,
  hasDeferredExpression, isSubscriptionRole,
  listRoleAssignments,
  scopedRoleAssignmentRoute,
  segments,
  sendError,
  sendJson,
  sendJsonPayload,
  setResponseReplacer,
  serviceBusNamespaceAuthorizationRuleListKeysRoute,
  monitorParentReadRoute,
  operationalInsightsWorkspaceSharedKeysRoute,
  storageAccountListSasRoute,
  storageAccountListKeysRoute,
  storageAccountParentRoute,
  synthesizeWebAppConfig,
  tokenResponse,
  validateTokenRequest,
  webFunctionListKeysRoute,
  webFunctionListSecretsRoute,
  webHostListKeysRoute,
  webListSyncFunctionTriggerStatusRoute,
  webSyncFunctionTriggersRoute,
  workflowRunActionRoute,
  workflowRunActionsCollectionRoute,
  workflowRunActionItemRoute,
  workflowRunRoute,
  workflowRunsCollectionRoute,
  workflowTriggerActionRoute,
  workflowTriggerHistoriesRoute,
  workflowTriggerHistoryActionRoute,
  workflowTriggerHistoryItemRoute,
  workflowTriggerReadRoute,
  workflowTriggerRunRoute,
  dataMigrationTaskCollectionRoute,
  dataMigrationTaskCommandRoute,
  dataMigrationTaskItemRoute,
  aksAgentPoolActionRoute,
  aksCommandResultRoute,
  aksCredentialActionRoute,
  aksManagedClusterActionRoute,
  aksRunCommandRoute,
  aksUpgradeProfileRoute,
  metricAlertStatusRoute,
  metricQueryExtensionRoute,
  withInlineTemplate, physicalRegions, regionCatalog, regionalFunctionPlan, canTakePlan, functionAppPropertiesError,
  deployerKey, generatedKey,
  guardKey, previewTemplateKey,
} from './server-support.mjs';
import { withoutTrailing } from '../../core/src/trim-run.mjs';
import { JsonShapeError } from '../../core/src/json-limits.mjs';
import { checkTags, StoreRefusal } from '../../core/src/stored-records.mjs';
import { assignmentKey, effectiveAssignment, selfAndAbove, storeOwnedResource } from '../../core/src/group-inventory.mjs';

// Revision templates seen per Container App, keyed by resource store.
const containerAppRevisionsByStore = new WeakMap();

const cdnProfileLocations = ['global', 'australiaeast', 'australiasoutheast', 'brazilsouth', 'canadacentral', 'canadaeast', 'centralindia', 'centralus', 'eastasia', 'eastus', 'eastus2', 'japaneast', 'japanwest', 'northcentralus', 'northeurope', 'southcentralus', 'southindia', 'southeastasia', 'westeurope', 'westindia', 'westus', 'westcentralus'];

function apiManagementApiContract(resource, { idOverride = null } = {}) {
  if (!resource) return null;
  const properties = resource.properties ?? {};
  const apiId = resource.apiId ?? String(resource.name ?? '').split('/').at(-1);
  const displayName = resource.displayName ?? properties.displayName ?? apiId;
  const apiRevision = properties.apiRevision ?? '1';
  const serviceUrl = resource.serviceUrl ?? properties.serviceUrl ?? '';
  const path = resource.path ?? properties.path ?? '';
  const protocols = resource.protocols ?? properties.protocols ?? ['https'];
  const subscriptionRequired = resource.subscriptionRequired ?? properties.subscriptionRequired ?? true;
  const subscriptionKeyParameterNames = properties.subscriptionKeyParameterNames ?? {
    header: 'Ocp-Apim-Subscription-Key',
    query: 'subscription-key',
  };
  const isCurrent = properties.isCurrent ?? true;
  const isOnline = properties.isOnline ?? true;
  return {
    id: idOverride ?? resource.id,
    name: apiId,
    type: 'Microsoft.ApiManagement/service/apis',
    apiRevision,
    apiRevisionDescription: properties.apiRevisionDescription ?? null,
    apiType: properties.apiType ?? null,
    apiVersion: properties.apiVersion ?? null,
    apiVersionDescription: properties.apiVersionDescription ?? null,
    apiVersionSet: properties.apiVersionSet ?? null,
    apiVersionSetId: properties.apiVersionSetId ?? null,
    authenticationSettings: properties.authenticationSettings ?? null,
    contact: properties.contact ?? null,
    description: properties.description ?? null,
    displayName,
    isCurrent,
    isOnline,
    license: properties.license ?? null,
    path,
    protocols,
    provisioningState: properties.provisioningState ?? 'Succeeded',
    serviceUrl,
    sourceApiId: properties.sourceApiId ?? null,
    subscriptionKeyParameterNames,
    subscriptionRequired,
    termsOfServiceUrl: properties.termsOfServiceUrl ?? null,
    properties: {
      provisioningState: properties.provisioningState ?? 'Succeeded',
      displayName,
      apiRevision,
      apiRevisionDescription: properties.apiRevisionDescription ?? null,
      apiType: properties.apiType ?? null,
      apiVersion: properties.apiVersion ?? null,
      apiVersionDescription: properties.apiVersionDescription ?? null,
      apiVersionSet: properties.apiVersionSet ?? null,
      apiVersionSetId: properties.apiVersionSetId ?? null,
      authenticationSettings: properties.authenticationSettings ?? null,
      contact: properties.contact ?? null,
      description: properties.description ?? null,
      isCurrent,
      isOnline,
      license: properties.license ?? null,
      serviceUrl,
      path,
      protocols,
      sourceApiId: properties.sourceApiId ?? null,
      subscriptionKeyParameterNames,
      subscriptionRequired,
      termsOfServiceUrl: properties.termsOfServiceUrl ?? null,
    },
  };
}

function apiManagementProductApiContract(associationResource, linkedApi) {
  if (!associationResource || !linkedApi) return null;
  return apiManagementApiContract(linkedApi);
}

function sendHeadStatus(res, status, headers = {}) {
  res.writeHead(status, {
    'content-length': 0,
    ...headers,
  });
  res.end();
}

function parseTimespan(value) {
  if (!value || !String(value).includes('/')) return { start: null, end: null };
  const [start, end] = String(value).split('/');
  return {
    start: Number.isFinite(Date.parse(start)) ? start : null,
    end: Number.isFinite(Date.parse(end)) ? end : null,
  };
}

function metricAggregationField(aggregation) {
  switch (String(aggregation ?? 'Average').toLowerCase()) {
    case 'total':
      return 'total';
    case 'maximum':
      return 'maximum';
    case 'minimum':
      return 'minimum';
    case 'count':
      return 'count';
    default:
      return 'average';
  }
}

function metricAlertStatusBody(alertResource, alertState) {
  return {
    id: `${alertResource.id}/status`,
    name: `${alertResource.name}/status`,
    type: 'Microsoft.Insights/metricAlerts/status',
    properties: {
      status: alertState?.status ?? 'Resolved',
      severity: alertResource.properties?.severity ?? null,
      lastUpdatedTime: alertState?.lastEvaluatedAt ?? null,
      monitoredScopes: alertResource.properties?.scopes ?? [],
      lastMetricValue: alertState?.lastMetricValue ?? null,
      actionGroupIds: alertState?.actionGroupIds ?? [],
    },
  };
}

function metricQueryBody({ scopeResource, metricName, metricNamespace, aggregation, timespan, samples }) {
  const aggregationField = metricAggregationField(aggregation);
  return {
    cost: 0,
    timespan: timespan ?? '',
    interval: 'PT1M',
    namespace: metricNamespace ?? '',
    resourceregion: scopeResource?.location ?? 'global',
    value: [
      {
        id: `${scopeResource?.id ?? ''}/providers/Microsoft.Insights/metrics/${encodeURIComponent(metricName ?? '')}`,
        type: 'Microsoft.Insights/metrics',
        name: {
          value: metricName ?? '',
          localizedValue: metricName ?? '',
        },
        displayDescription: 'GlobalStack bounded local metrics query surface.',
        unit: aggregationField === 'count' ? 'Count' : 'Count',
        timeseries: [
          {
            data: samples.map(sample => ({
              timeStamp: sample.timestamp,
              [aggregationField]: sample.value,
            })),
          },
        ],
      },
    ],
  };
}

function metricQueryScopes(scopeResource) {
  if (!scopeResource) return [];
  if (String(scopeResource.type ?? '').toLowerCase() === 'microsoft.insights/metricalerts') {
    const scopes = Array.isArray(scopeResource.properties?.scopes) ? scopeResource.properties.scopes : [];
    return scopes.filter(Boolean);
  }
  return scopeResource.id ? [scopeResource.id] : [];
}

function isLocalRoute(target) {
  try { return armRequestPath(target).pathname.startsWith('/_globalstack/'); } catch { return false; }
}

/** The key of the operation that a polling address names, or undefined: its ID, or for a private DNS operation also its group. */
function operationKey(address) {
  const [, id, scope, dnsId] = /\/providers\/Microsoft\.Resources\/operationStatuses\/([^/?]+)|(\/resourceGroups\/[^/]+)\/providers\/Microsoft\.Network\/privateDnsOperation(?:Statuses|Results)\/([^/?]+)(?:\?|$)/i.exec(address) ?? [];
  return (id ?? (dnsId && `${decodeURIComponent(scope)}/${dnsId}`))?.toLowerCase();
}

const linkType = 'Microsoft.Network/privateDnsZones/virtualNetworkLinks';
/** The headers of an accepted write or deletion of a link. Its polling addresses are in its group, as recorded from Azure. */
function linkOperationHeaders(req, route, operationId, apiVersion, retryAfter = 1) {
  const base = `${facadeOrigin(req)}/subscriptions/${route.subscriptionId}/resourceGroups/${encodeURIComponent(route.resourceGroupName)}/providers/Microsoft.Network/privateDnsOperation`;
  const query = `?api-version=${encodeURIComponent(apiVersion)}`;
  return { 'azure-asyncoperation': `${base}Statuses/${operationId}${query}`, location: `${base}Results/${operationId}${query}`, 'retry-after': String(retryAfter) };
}

// Azure stamps every Resource Manager answer with these IDs, and clients log them. Operation IDs handed out in polling
// headers are remembered so that only those can be polled.
export function withArmResponseHeaders(req, res, rememberOperation = () => {}, rememberPoll = () => {}) {
  const writeHead = res.writeHead;
  res.writeHead = function (status, ...rest) {
    const requestId = randomUUID();
    const sent = rest.find(item => item && typeof item === 'object') ?? {};
    for (const [name, value] of Object.entries(sent)) {
      if (!/^(azure-asyncoperation|location)$/i.test(name)) continue;
      const operation = operationKey(value);
      if (operation) rememberOperation(operation);
      rememberPoll(value);
    }
    if (!res.headersSent && !isLocalRoute(req.url)) {
      const correlation = req.headers['x-ms-correlation-request-id'];
      res.setHeader('x-ms-request-id', requestId);
      res.setHeader('x-ms-correlation-request-id', typeof correlation === 'string' && /^[0-9a-f-]{36}$/i.test(correlation) ? correlation : requestId);
      res.setHeader('x-ms-routing-request-id', `EASTUS:${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}:${requestId}`);
    }
    return writeHead.call(this, status, ...rest);
  };
}

function openAiRestrictionCheck(entries) {
  if (!Array.isArray(entries)) throw new TypeError('Expected a list of OpenAI restrictions');
  const key = (subscription, location) => subscription.toLowerCase() + '/' + location.toLowerCase().replaceAll(' ', '');
  const blocked = new Set(entries.map(({ subscriptionId, location }) => {
    if (typeof subscriptionId !== 'string' || !/^[a-z0-9-]+$/i.test(subscriptionId)
      || typeof location !== 'string' || !/^[a-z0-9]+( [a-z0-9]+)*$/i.test(location)) {
      throw new TypeError('Invalid OpenAI subscription or location');
    }
    return key(subscriptionId, location);
  }));
  return (subscription, location) => typeof location === 'string' && blocked.has(key(subscription, location));
}

function recordSoftDeletion(store, resource, byVault) {
  if (resource?.type !== 'Microsoft.ApiManagement/service') return softDeleteVault(store, resource, byVault);
  const { name, location, id: serviceId } = resource;
  const deletionDate = store.nowIso();
  store.deletedServices.set(name.toLowerCase(), {
    id: `/subscriptions/${serviceId.split('/')[2]}/providers/Microsoft.ApiManagement/locations/${location}/deletedServices/${name}`,
    name, type: 'Microsoft.ApiManagement/deletedServices',
    properties: { location, serviceId, deletionDate, scheduledPurgeDate: new Date(Date.parse(deletionDate) + 48 * 3600000).toISOString() },
  });
}

export function createArmRequestHandler({
  store = new ResourceStore(),
  persist = false,
  // The stricter template limits for a process that also grades; the emulator sets this when the grader interface is on.
  evaluationMode = false,
  deploymentQueueMs = Number(process.env.GLOBALSTACK_DEPLOYMENT_QUEUE_MS ?? 0),
  capturedCreates = process.env.GLOBALSTACK_AZURE_CREATE_RESPONSES !== 'legacy',
  providerCatalog = null,
  postgresRegions = null,
  computeAvailability = null,
  subscriptionAvailable = true,
  unregisteredProviders = [],
  openAiRestrictions = [],
  redisCreationRetired = false,
  onRedisKeyChange = null,
  onResourcePut = null,
  onResourceDelete = null,
  stateContents = null,
  // Answers further local routes of the surrounding process: async ({ req, method, pathname }) => { status, body, headers } or null.
  localRoute = null,
  // The recorder of calls between resources, served on /_globalstack/calls.
  flow = null,
  workflowRunner = null,
  dataFactoryRunner = null,
  migrationRunner = null,
  metricStore = null,
  kubernetesRouter = null,
  functionsRouter = null,
  searchRouter = null,
  appServiceRouter = null,
  // The local Key Vault data plane, which holds the secrets a template parameter may refer to.
  keyVaultRouter = null,
  // Opt-in caller authorization: { trusts } for workload tokens; the local token stays a subscription Owner.
  // With publicToken null, globalstack-local-token is not one. signIn answers the token requests of other clients.
  authorization = null,
  // Compute control plane shared with the instance metadata service, or a runtime for a new one.
  compute = null,
  computeRuntime = null,
  // Runs container group containers; null keeps container groups metadata-only.
  containerGroupRuntime = null,
  // Returns the listening endpoints of the surrounding emulator process for the health response.
  endpoints = null,
  // async req => the state of Microsoft's messaging emulators per namespace, or null when they are off or the caller may not see it.
  messaging = null,
  tls = null,
  // Returns the public certificate of the HTTPS listener as PEM text, or null when the listener is off. Never the key.
  tlsCertificate = null,
  started = () => true,
  // Hostname suffix that replaces core.windows.net in storage endpoints for every caller; null does so for azurerm only.
  storageEndpointSuffix = configuredStorageEndpointSuffix(),
  // Refuses what an evaluation profile leaves out: { refusedRequest(method, pathname, readBody), refusedWrite(type, body) }.
  profile = null,
  // Keeps the resolved body of each deployment step for the grader.
  recordDeploymentBodies = false,
  activityLog = createActivityLog(),
} = {}, detached = null) {
  void persist;
  const checkComputeAvailability = computeAvailabilityCheck(computeAvailability);
  const queue = deploymentQueue(store, deploymentQueueMs);
  const computePlane = compute ?? createComputeControlPlane({ store, runtime: computeRuntime });
  const networkSecurityPlane = createNetworkSecurityPlane({ store });
  const containerGroupPlane = createContainerGroupPlane({ store, runtime: containerGroupRuntime });
  const isOpenAiRestricted = openAiRestrictionCheck(openAiRestrictions);
  const unregistered = new Set(unregisteredProviders.map(name => name.toLowerCase()));
  const armAuthorizer = authorization ? createArmAuthorizer({ store, trusts: authorization.trusts ?? [], localToken: localIdentity.accessToken, publicToken: authorization.publicToken, administrator: authorization.administrator,
    subscriptionId: () => localIdentity.subscriptionId }) : null;
  function checkPreviewTemplate(template) {
    const declared = secretDeclarations(template);
    const secrets = new Set(Object.entries(template.parameters ?? {}).filter(([, definition]) => declared(definition)).map(([name]) => name.toLowerCase()));
    if (!secrets.size) return;
    // Secure parameters can only be read by an exact expression in an omitted property.
    const hidden = new WeakMap();
    if (!policy.hasAssignments()) for (const resource of Object.values(template.resources ?? {})) {
      const fields = writeOnlyProperties.get(typeof resource?.type === 'string' ? resource.type.toLowerCase() : '');
      if (!plain(resource?.properties) || !fields) continue;
      const keys = new Set(), ambiguous = new Set();
      for (const key of Object.keys(resource.properties).map(key => key.toLowerCase())) {
        if (keys.has(key)) ambiguous.add(key);
        keys.add(key);
      }
      hidden.set(resource.properties, new Set(fields.filter(field => !field.show && !field.path.includes('.')
        && !ambiguous.has(field.path.toLowerCase())).map(field => field.path.toLowerCase())));
    }
    const waiting = [template];
    while (waiting.length) {
      const value = waiting.pop();
      if (typeof value === 'string' && /^\s*\[(?!\[)/.test(value)) {
        const expression = value.replace(/parameters\('([^']+)'\)/gi, (match, name) => secrets.has(name.toLowerCase()) ? match : '');
        if (/\b(?:parameters|deployment)\s*\(/i.test(expression)) {
          throw Object.assign(new Error('A secure parameter can reach the preview. Remove its expression uses or use deployment validate.'), { code: 'GlobalStackWhatIfNotImplemented' });
        }
      } else if (value && typeof value === 'object') {
        for (const [key, item] of Object.entries(value)) {
          waiting.push(key);
          const direct = typeof item === 'string' && /^\s*\[\s*parameters\('([^']+)'\)\s*\]\s*$/.exec(item);
          if (!direct || !secrets.has(direct[1].toLowerCase()) || !hidden.get(value)?.has(key.toLowerCase())) waiting.push(item);
        }
      }
    }
  }
  let previewRemediation;
  const policy = createPolicyEngine({ store, evaluationMode, deploy: ({ principalId, ...args }) => {
    if (detached) return previewRemediation = previewRefusal('Preview cannot run policy remediation. Deploy to a separate local instance.');
    // As on Azure, the deployment of a policy has the roles of the identity of its assignment.
    return withRemediationMeter(() => applyMeteredDeployment({ ...args,
      caller: armAuthorizer ? { principal: String(principalId ?? '').toLowerCase(), owner: false } : null }, true), evaluationMode);
  } });
  // Checks what a template reads: a resource, the result of a list function, or a secret of a vault.
  const templateGuard = caller => (armAuthorizer && caller && !caller.owner ? (id, action) => {
    const target = typeof id === 'string' ? armRequestAction(action === 'read' ? 'GET' : 'POST', action === 'read' ? id : `${id}/${action}`) : null;
    if (target && armAuthorizer.allowed(caller, target.scope, target.action)) return;
    const { code, message } = armAuthorizer.denial(caller, target?.scope ?? String(id), target?.action ?? action);
    throw Object.assign(new Error(message), { code, status: 403 });
  } : undefined);
  // A resource gets the roles of a user-assigned identity, so attaching one needs a permission on it.
  function identityRefusal(caller, id, action, body) {
    if (!armAuthorizer || !caller || caller.owner) return null;
    const assign = 'Microsoft.ManagedIdentity/userAssignedIdentities/assign/action';
    const attached = Object.keys(body?.identity?.userAssignedIdentities ?? {});
    if (!attached.length) return null;
    const may = armAuthorizer.allowedAmong(caller), refused = attached.find(identity => !may(identity, assign));
    return refused === undefined ? null : { status: 403, body: { error: armAuthorizer.linkedDenial(caller, id, action, { id: refused, action: assign }) } };
  }
  function roleDefinitionRefusal(caller, id, verb, previous, next = []) {
    if (!Array.isArray(previous) || previous.some(scope => typeof scope !== 'string' || !scope)) {
      return envelopedError(400, 'InvalidRequestContent', 'The stored role has invalid assignable scopes.');
    }
    const scopes = [...new Map([...previous, ...next].map(scope => [scope.toLowerCase(), scope])).values()];
    for (const scope of scopes) {
      const blocked = lockedOperation(store, verb === 'delete' ? 'DELETE' : 'PUT', `${scope}/providers/Microsoft.Authorization/roleDefinitions/${roleGuid(id)}`);
      if (blocked) return blocked;
    }
    if (!armAuthorizer || !caller || caller.owner) return null;
    const action = `Microsoft.Authorization/roleDefinitions/${verb}`, may = armAuthorizer.allowedAmong(caller);
    const refused = scopes.find(scope => !may(scope, action));
    return refused === undefined ? null : { status: 403, body: { error: armAuthorizer.linkedDenial(caller, id, action, { id: refused, action }) } };
  }

  function assignmentUpdateProblem(existing, properties, unknown = []) {
    if (existing && ['principalId', 'roleDefinitionId'].some(name => !unknown.includes(name)
      && (typeof properties?.[name] !== 'string' || String(existing.properties?.[name]).toLowerCase() !== properties[name].toLowerCase()))) {
      return envelopedError(400, 'RoleAssignmentUpdateNotPermitted', 'The principal, role and scope of an existing role assignment cannot be changed.');
    }
    return null;
  }

  function assignedRoleRefusal(key) {
    if (store.resources.ofType('Microsoft.Authorization/roleAssignments').some(({ properties }) =>
      typeof properties?.roleDefinitionId === 'string' && properties.roleDefinitionId.toLowerCase() === key)) {
      return envelopedError(400, 'RoleDefinitionHasAssignments', 'Remove assignments before deleting this role definition.');
    }
    return null;
  }

  function putRoleDefinition(caller, requestedId, body) {
    const id = storedId(requestedId), key = id.toLowerCase();
    const existing = store.resources.get(key);
    const { roleName, description, assignableScopes, permissions } = body.properties;
    const tags = plain(body.tags) ? body.tags : undefined;
    if (tags && Object.values(tags).some(value => typeof value !== 'string')) return envelopedError(400, 'InvalidRequestContent', 'Tag values must be strings.');
    checkTags('Microsoft.Authorization/roleDefinitions', tags);
    const refused = roleDefinitionRefusal(caller, requestedId, 'write', existing ? existing.properties?.assignableScopes : [], assignableScopes);
    if (refused) return refused;
    const blocks = permissions.map(({ actions = [], notActions = [], dataActions = [], notDataActions = [] }) =>
      ({ actions, notActions, dataActions, notDataActions }));
    const updatedOn = store.nowIso();
    const resource = { id, name: roleGuid(id), type: 'Microsoft.Authorization/roleDefinitions',
      ...(tags === undefined ? {} : { tags }),
      properties: { roleName, description, type: 'CustomRole', assignableScopes, updatedOn,
        createdOn: existing?.properties?.createdOn ?? updatedOn, permissions: blocks } };
    storeOwnedResource(store.resources, key, structuredClone(resource));
    return { status: 201, body: resource };
  }
  const resourceGroupType = 'Microsoft.Resources/subscriptions/resourceGroups';
  // Policies see the zones that the store keeps when a write leaves them out.
  function withKeptZones(write) {
    const zones = zonalNetworkTypes.has(write.type) && plain(write.body) && write.body.zones == null ? store.resources.get(write.id.toLowerCase())?.zones : null;
    return zones ? { ...write, body: { ...write.body, zones } } : write;
  }
  // Policy evaluation of a write: append and modify change the body, deny rejects it with 403 RequestDisallowedByPolicy.
  function policyGate({ id, type, name, body, kept, unknownMountKeys, apiVersion = null, dryRun = false }) {
    if (body && type === 'Microsoft.App/managedEnvironments/storages') body = withoutStorageAndClusterSecrets(body, type);
    if (type === 'Microsoft.App/containerApps' && (body?.properties?.environmentId || body?.properties?.managedEnvironmentId)) {
      const { environmentId, managedEnvironmentId } = body.properties;
      body = { ...body, properties: { ...body.properties, environmentId: environmentId || managedEnvironmentId, managedEnvironmentId: managedEnvironmentId || environmentId } };
    }
    try {
      const outcome = policy.evaluateWrite(policy.viewForWrite({ id, type, name, body }), { apiVersion, dryRun, unknownMountKeys,
        hide: kept && (view => ({ ...view, properties: withoutKeptSecrets(view.properties, kept) })) });
      // A policy can copy private values into other fields before a deny.
      if (type === webhookType || type === 'Microsoft.Web/sites/config' && /\/config\/web$/i.test(id) && body?.properties?.azureStorageAccounts != null) {
        for (const { info } of outcome.denial?.additionalInfo ?? []) delete info.evaluationDetails;
      }
      if (outcome.denial) return { error: { status: 403, body: { error: outcome.denial } }, view: outcome.view };
      if (detached && outcome.changed && !isDeepStrictEqual(body.properties,
        withoutPreviewSiteLogSecrets(readableResource({ id, type, properties: body.properties })).properties)) {
        return { error: previewRefusal(`A policy can copy private values from ${type}. Preview without that policy or deploy to a separate local instance.`) };
      }
      if (type === 'Microsoft.App/containerApps' && outcome.changed
        && ['managedEnvironmentId', 'environmentId'].some(name => outcome.view.properties?.[name] !== body?.properties?.[name])) {
        return { error: envelopedError(501, 'GlobalStackResourceTypeNotEmulated', 'A policy that changes the environment of an app is not supported locally.') };
      }
      if (outcome.changed && /^Microsoft\.Authorization\/role(?:Assignments|Definitions)$/i.test(type)) {
        return { error: envelopedError(501, 'GlobalStackPolicyEffectNotSupported', 'A policy cannot change a role assignment or definition.') };
      }
      return { changed: outcome.changed, view: outcome.view };
    } catch (error) {
      if (!String(error.code ?? '').startsWith('GlobalStack')) throw error;
      return { error: { status: error.status ?? 501, body: { error: { code: error.code, message: error.message } } } };
    }
  }
  // The private endpoint connections a route names on its target, or null when there is nothing by that name.
  function targetConnections(route) {
    const [type, target, child, name] = route.typePath.split('/');
    if (child?.toLowerCase() !== 'privateendpointconnections') return null;
    const resource = store.getResource({ ...route, typePath: `${type}/${target}` });
    const connections = (resource?.properties?.privateEndpointConnections ?? []).filter(each => !name || each.name.toLowerCase() === name.toLowerCase());
    return resource && (connections.length || !name) ? connections : null;
  }
  function policyAfterWrite(resource, type = resource?.type) {
    if (!resource?.id) return;
    try { policy.afterWrite(policy.viewForWrite({ id: resource.id, type, name: resource.name, body: resource })); }
    catch (error) { if (!String(error.code ?? '').startsWith('GlobalStack')) throw error; }
  }
  // The answer to a write the store refused.
  const refusalAnswer = error => {
    if (!(error instanceof StoreRefusal)) throw error;
    return { status: error.status, body: { error: { code: error.code, message: error.message, details: [] } } };
  };
  function checkResourceGroup(subscriptionId, name, body, dryRun = false) {
    const blocked = lockedOperation(store, 'PUT', `/subscriptions/${subscriptionId}/resourceGroups/${name}`);
    if (blocked) return { error: blocked };
    const existing = store.getResourceGroup(subscriptionId, name);
    const badName = existing ? null : resourceGroupNameError(name);
    if (badName) return { error: badName };
    if (typeof body?.location !== 'string' || !body.location.trim()) return { error: locationRequired() };
    if (/[^A-Za-z0-9 (),]/.test(body.location)) return { error: invalidResourceLocation(body.location) };
    const canonical = value => value.toLowerCase().replaceAll(' ', '');
    const location = canonical(body.location);
    if (existing && canonical(existing.location) !== location) {
      return { error: envelopedError(409, 'InvalidResourceGroupLocation',
        `The resource group '${name}' already exists in location '${existing.location}'.`) };
    }
    const gate = policyGate({ id: `/subscriptions/${subscriptionId}/resourceGroups/${name}`, type: resourceGroupType, name, dryRun,
      body: { location, tags: body.tags ?? existing?.tags ?? {} } });
    return { error: gate.error, location, gate };
  }
  function putResourceGroupWithPolicy(subscriptionId, name, body) {
    const { error, location, gate } = checkResourceGroup(subscriptionId, name, body);
    if (error) return { error };
    let result;
    try { result = store.putResourceGroup(subscriptionId, name, { ...body, location, ...(gate.changed ? { tags: gate.view.tags } : {}) }); }
    catch (error) { return { error: refusalAnswer(error) }; }
    policyAfterWrite(result.resourceGroup, resourceGroupType);
    return result;
  }
  const previews = detached ? null : deploymentPreviews(store, (scope, body, caller, headers) => {
    const copyStore = () => store.forkForPreview((copy, entries) => {
      copyPreviewPolicies(store, copy, entries);
      const history = containerAppRevisionsByStore.get(store);
      if (history) {
        const revisions = new Map();
        entries(history, revisions);
        containerAppRevisionsByStore.set(copy, revisions);
      }
    });
    const fork = copyStore(), before = store.resources.size || store.managementLocks.size ? copyStore() : null;
    const handler = copy => createArmRequestHandler({ store: copy, evaluationMode, capturedCreates, providerCatalog,
      postgresRegions, computeAvailability, subscriptionAvailable, unregisteredProviders, openAiRestrictions,
      redisCreationRetired, profile, storageEndpointSuffix, deploymentQueueMs: 0, activityLog: null,
      authorization: authorization ? {} : null },
    { compute: Boolean(compute || computeRuntime), containers: Boolean(containerGroupRuntime),
      migration: Boolean(migrationRunner), functions: Boolean(functionsRouter) });
    const readHeaders = { ...headers, authorization: `Bearer ${localIdentity.accessToken}` };
    const read = handle => (id, version) => {
      const segments = id.split('/');
      if (segments.some(part => part === '.' || part === '..')) return { status: 400 };
      const path = segments.map(encodeURIComponent).join('/') + '?api-version=' + encodeURIComponent(version);
      return sendArmInMemory(handle, 'GET', path, null, readHeaders);
    };
    const afterHandler = handler(fork);
    return { fork, before, readBefore: before ? read(handler(before)) : () => null, readAfter: read(afterHandler),
      ...afterHandler.deploy({ ...scope, body: { ...body, name: scope.deploymentName }, caller, generated: new Map() }) };
  });
  const completedDeletions = new Map();
  function deletionLocation(req, subscriptionId, apiVersion, status = 204) {
    const now = Date.now();
    // Receipts share a lifetime and are inserted in expiry order.
    for (const [path, { expiry }] of completedDeletions) {
      if (expiry >= now) break;
      completedDeletions.delete(path);
    }
    const operationPath = `/subscriptions/${subscriptionId}/providers/Microsoft.Resources/operationResults/${randomUUID()}`;
    completedDeletions.set(operationPath.toLowerCase(), { expiry: now + 300000, status });
    return `${facadeOrigin(req)}${operationPath}?api-version=${encodeURIComponent(apiVersion ?? '2022-09-01')}`;
  }
  function deletionAccepted(req, res, url, subscriptionId, status) {
    res.writeHead(202, { location: deletionLocation(req, subscriptionId, url.searchParams.get('api-version'), status), 'retry-after': '0' });
    res.end();
  }
  // As short as other held operations are by default. Azure asks for 30 seconds.
  const linkDeletionSeconds = 1;
  function deleteLinkLater(req, res, { providerRoute, resourceType, resource, apiVersion }) {
    const remove = store.charge();
    const deletion = store.holdDeletion(providerRoute, { until: store.clock.now() + linkDeletionSeconds * 1000, remove: () => remove(() => {
      store.deleteResource(providerRoute);
      onResourceDelete?.({ store, providerRoute, resourceType, resource });
    }) });
    const operationId = randomUUID();
    const headers = linkOperationHeaders(req, providerRoute, operationId, apiVersion, linkDeletionSeconds);
    store.registerAsyncOperation(operationKey(headers.location), { providerRoute, result: { retryAfterSeconds: linkDeletionSeconds, deletion } });
    return sendJson(res, 202, undefined, headers);
  }
  const postgresTypes = new Set(['Microsoft.DBforPostgreSQL/flexibleServers', 'Microsoft.DBforPostgreSQL/flexibleServers/databases']);
  const serverFirewallTypes = ['Microsoft.DBforPostgreSQL/flexibleServers/firewallRules', 'Microsoft.DBforMySQL/flexibleServers/firewallRules'];
  const serverFirewallBody = resource => ({
    properties: {
      startIpAddress: resource.properties.startIpAddress,
      endIpAddress: resource.properties.endIpAddress,
    },
    id: resource.id,
    name: resource.name.split('/').at(-1),
    type: resource.type,
  });

  const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  // A share keeps its protocol, and policy sees the kept one. It sees an invalid value as it was sent.
  function withKeptShareProtocol(resourceType, resourceId, body) {
    if (resourceType !== 'Microsoft.Storage/storageAccounts/fileServices/shares' || !['SMB', 'NFS'].includes(body?.properties?.enabledProtocols)) return body;
    const enabledProtocols = store.resources.get(resourceId.toLowerCase())?.properties?.enabledProtocols ?? body.properties.enabledProtocols;
    return { ...body, properties: { ...body.properties, enabledProtocols } };
  }
  function validateShareBody(resourceType, body) {
    if (resourceType !== 'Microsoft.Storage/storageAccounts/fileServices/shares') return null;
    const invalid = validateShareWrite(body);
    if (invalid) return invalid;
    // Null metadata counts as left out, so the stored metadata stays.
    if (body.properties?.metadata === null) delete body.properties.metadata;
    return null;
  }

  function validStorageNetworkAcls(value) {
    if (!plain(value)) return false;
    // A partial update names at least one setting that is known here. A whole object has its default action.
    const partial = !Object.hasOwn(value, 'defaultAction') && Object.keys(value).length > 0
      && Object.keys(value).every(key => ['bypass', 'ipRules', 'ipv6Rules', 'virtualNetworkRules', 'resourceAccessRules'].includes(key));
    const access = value.resourceAccessRules;
    if (partial && access !== undefined && !(Array.isArray(access) && access.every(rule => plain(rule) && typeof rule.resourceId === 'string' && rule.resourceId
      && (rule.tenantId == null || typeof rule.tenantId === 'string')))) return false;
    if (partial && Array.isArray(value.virtualNetworkRules) && value.virtualNetworkRules.some(rule => rule?.state != null && typeof rule.state !== 'string')) return false;
    if (!partial && !['Allow', 'Deny'].includes(value.defaultAction)) return false;
    if (value.bypass !== undefined && !(typeof value.bypass === 'string'
      && value.bypass.split(',').every(item => ['None', 'AzureServices', 'Logging', 'Metrics'].includes(item.trim())))) return false;
    const rules = (list, field) => list === undefined || (Array.isArray(list) && list.every(rule => plain(rule) && typeof rule[field] === 'string' && rule[field]
      && (rule.action === undefined || rule.action === 'Allow')));
    return rules(value.ipRules, 'value') && (!partial || rules(value.ipv6Rules, 'value')) && rules(value.virtualNetworkRules, 'id') && (value.resourceAccessRules === undefined || Array.isArray(value.resourceAccessRules));
  }
  const serverTypes = new Set(['Microsoft.DBforPostgreSQL/flexibleServers', 'Microsoft.DBforMySQL/flexibleServers']);
  const serverFields = ['version', 'administratorLoginPassword', 'availabilityZone', 'backup', 'dataEncryption', 'highAvailability', 'maintenanceWindow', 'network', 'storage', 'publicNetworkAccess', 'replicationRole'];
  const monitorScopeType = 'Microsoft.Insights/privateLinkScopes';
  const monitorLinkType = monitorScopeType + '/scopedResources';
  const immutabilityPolicy = 'Microsoft.Storage/storageAccounts/blobServices/containers/immutabilityPolicies';
  const policyMismatch = (policy, match) => match !== undefined && (!policy || (match.trim() !== '*' && !match.split(',').some(tag => tag.trim() === policy.etag)));
  const isRegistryChild = type => type === webhookType || type === replicationType;
  const webhookLimits = { Basic: 2, Standard: 10, Premium: 500 };
  const registryChildren = (registry, type) => store.resources.ofType(type).filter(({ id }) => id.toLowerCase().startsWith(`${registry.id}/`.toLowerCase()));
  const patchableAccounts = {
    'Microsoft.Storage/storageAccounts/fileServices/shares': { label: 'file share', fields: '*', keys: ['properties'] },
    'Microsoft.ContainerService/managedClusters': { label: 'managed cluster', keys: ['tags'], fields: [] },
    'Microsoft.Sql/servers/databases': { label: 'SQL database', fields: '*', keys: ['tags', 'properties', 'sku'] },
    'Microsoft.AppConfiguration/configurationStores': { label: 'configuration store', fields: '*', keys: ['tags', 'properties', 'sku', 'identity'] },
    'Microsoft.Cache/redis': { label: 'Redis cache', fields: [
      'sku', 'disableAccessKeyAuthentication', 'enableNonSslPort', 'minimumTlsVersion', 'publicNetworkAccess',
      'redisConfiguration', 'redisVersion', 'replicasPerMaster', 'replicasPerPrimary', 'shardCount', 'tenantSettings', 'updateChannel',
    ] },
    'Microsoft.DBforMySQL/flexibleServers': { label: 'MySQL server', fields: serverFields },
    'Microsoft.DBforPostgreSQL/flexibleServers': { label: 'PostgreSQL server', fields: [...serverFields, 'authConfig', 'replica'] },
    'Microsoft.ApiManagement/service': { label: 'API Management service', fields: [
      'publisherName', 'publisherEmail', 'notificationSenderEmail', 'apiVersionConstraint', 'certificates',
      'hostnameConfigurations', 'customProperties', 'publicNetworkAccess', 'virtualNetworkType', 'virtualNetworkConfiguration',
      'additionalLocations', 'developerPortalStatus', 'legacyPortalStatus', 'disableGateway', 'enableClientCertificate', 'natGatewayState', 'publicIpAddressId',
    ] },
    'Microsoft.Cdn/profiles/afdEndpoints': { label: 'endpoint', fields: ['enabledState'] },
    'Microsoft.EventGrid/topics': { label: 'topic', fields: [
      'inputSchema', 'inputSchemaMapping', 'publicNetworkAccess', 'inboundIpRules', 'disableLocalAuth',
      'dataResidencyBoundary', 'minimumTlsVersionAllowed', 'eventTypeInfo',
    ] },
    'Microsoft.KeyVault/vaults': { label: 'vault', fields: [
      'tenantId', 'sku', 'accessPolicies', 'enableRbacAuthorization', 'enabledForDeployment',
      'enabledForDiskEncryption', 'enabledForTemplateDeployment', 'enableSoftDelete', 'softDeleteRetentionInDays',
      'enablePurgeProtection', 'networkAcls', 'publicNetworkAccess',
    ] },
    'Microsoft.EventHub/namespaces': { label: 'Event Hubs namespace', identity: true, properties: {
      disableLocalAuth: value => typeof value === 'boolean',
      isAutoInflateEnabled: value => typeof value === 'boolean',
      maximumThroughputUnits: value => Number.isInteger(value) && value >= 0,
      minimumTlsVersion: value => ['1.0', '1.1', '1.2', '1.3'].includes(value),
      publicNetworkAccess: value => ['Enabled', 'Disabled', 'SecuredByPerimeter'].includes(value),
      kafkaEnabled: value => typeof value === 'boolean',
      zoneRedundant: value => typeof value === 'boolean',
    } },
    [webhookType]: { label: 'registry webhook', fields: ['actions', 'serviceUri', 'customHeaders', 'status', 'scope'] },
    [replicationType]: { label: 'registry replication', fields: ['regionEndpointEnabled', 'zoneRedundancy'] },
    'Microsoft.ContainerRegistry/registries/scopeMaps': { label: 'scope map', keys: ['properties'], fields: ['description', 'actions'] },
    'Microsoft.ContainerRegistry/registries': { label: 'container registry', skus: ['Basic', 'Standard', 'Premium'], properties: {
      anonymousPullEnabled: value => typeof value === 'boolean',
      dataEndpointEnabled: value => typeof value === 'boolean',
      dataEndpointHostNames: () => true,
      networkRuleSet: () => true, // Validate with the resulting SKU on the shared write path.
      adminUserEnabled: value => typeof value === 'boolean',
      policies: value => value != null && Object.hasOwn(value, 'retentionPolicy') && Object.keys(value).length === 1,
      publicNetworkAccess: value => ['Enabled', 'Disabled'].includes(value),
    } },
    'Microsoft.ManagedIdentity/userAssignedIdentities': { label: 'user-assigned identity', properties: {} },
    'Microsoft.Storage/storageAccounts': { label: 'storage account', properties: {
      largeFileSharesState: value => ['Enabled', 'Disabled'].includes(value),
      ...Object.fromEntries(patchableStorageBooleans.map(name => [name, value => typeof value === 'boolean'])),
      minimumTlsVersion: value => ['TLS1_0', 'TLS1_1', 'TLS1_2', 'TLS1_3'].includes(value),
      publicNetworkAccess: value => ['Enabled', 'Disabled', 'SecuredByPerimeter'].includes(value),
      networkAcls: validStorageNetworkAcls,
      accessTier: value => ['Hot', 'Cool', 'Cold'].includes(value),
      encryption: value => value !== null && typeof value === 'object' && !Array.isArray(value),
    }, identity: true },
    'Microsoft.CognitiveServices/accounts': { label: 'Cognitive Services account', properties: {
      publicNetworkAccess: value => ['Enabled', 'Disabled', 'SecuredByPerimeter'].includes(value),
      disableLocalAuth: value => typeof value === 'boolean',
    } },
  };
  const withTier = sku => typeof sku?.name === 'string' ? { ...sku, tier: sku.name.split('_', 1)[0] } : sku;
  function canChangeStorageSku(account, name, requestedKind = account.kind) {
    if (typeof account.kind !== 'string' || typeof requestedKind !== 'string') return false;
    const kind = account.kind.toLowerCase();
    if (requestedKind.toLowerCase() !== kind) return false;
    const regional = ['Standard_LRS', 'Standard_GRS', 'Standard_RAGRS'];
    const zonal = ['Standard_ZRS', 'Standard_GZRS', 'Standard_RAGZRS'];
    const current = account.sku?.name;
    return (['storage', 'storagev2', 'blobstorage'].includes(kind) && regional.includes(current) && regional.includes(name))
      || (kind === 'storagev2' && zonal.includes(current) && zonal.includes(name));
  }

  // Read as stored: getResource would move the resource on.
  function storedAsIs(id) {
    const route = providerRouteFromResourceId(id);
    return route ? store.resources.get(storedId(operationId({ kind: 'resource', providerRoute: route })).toLowerCase()) : undefined;
  }

  const without = (resource, field) => ({ ...resource, properties: { ...resource.properties, [field]: undefined } });

  // Reads the raw store, so that a check does not advance provisioning lifecycles.
  const storedResource = id => {
    id = storedId(id);
    const resource = store.resources.get(String(id).toLowerCase());
    if (resource) return store.linked()(structuredClone(resource));
    const match = /^(.*\/providers\/Microsoft\.Network\/[^/]+\/[^/]+)\/([^/]+)\/([^/]+)$/i.exec(id);
    if (!match) {
      const role = /^\/subscriptions\/([^/]+)\/providers\/Microsoft\.Authorization\/roleDefinitions\/([^/]+)$/i.exec(id);
      return role && role[1].toLowerCase() === localIdentity.subscriptionId.toLowerCase() ? builtinRoleDefinition(role[2], role[1], '2022-04-01') : null;
    }
    const parent = store.resources.get(match[1].toLowerCase());
    const collections = parent?.type === 'Microsoft.Network/loadBalancers' ? balancerCollections
      : parent?.type === 'Microsoft.Network/applicationGateways' ? ['gatewayIPConfigurations', 'frontendIPConfigurations',
        'frontendPorts', 'backendAddressPools', 'backendHttpSettingsCollection', 'httpListeners', 'requestRoutingRules', 'probes']
      : parent?.type === 'Microsoft.Network/routeTables' ? ['routes']
      : ['Microsoft.Network/networkInterfaces', 'Microsoft.Network/virtualNetworkGateways'].includes(parent?.type) ? ['ipConfigurations']
      : parent?.type === 'Microsoft.Network/networkSecurityGroups' ? ['securityRules', 'defaultSecurityRules']
      : parent?.type === 'Microsoft.Network/serviceEndpointPolicies' ? ['serviceEndpointPolicyDefinitions'] : [];
    const key = collections.find(name => name.toLowerCase() === match[2].toLowerCase());
    const entries = key && parent.properties[key];
    const child = Array.isArray(entries) && entries.find(item => typeof item?.name === 'string' && item.name.toLowerCase() === match[3].toLowerCase());
    if (!child) return null;
    const entry = parent.type === 'Microsoft.Network/loadBalancers' ? loadBalancerEntry(parent.id, key, child) : child.properties ? child
      : { name: child.name, properties: Object.fromEntries(Object.entries(child).filter(([field]) => !['name', 'id', 'type', 'etag'].includes(field))) };
    return structuredClone({ ...entry, id: `${parent.id}/${key}/${child.name}`, type: `${parent.type}/${key}` });
  };

  function invalidResourceBody(resourceType, body) {
    if (resourceType.startsWith('Microsoft.Network/privateDnsZones/')) return !plain(body) || (body.properties != null && !plain(body.properties));
    if (!['Microsoft.Cache/redis', 'Microsoft.ApiManagement/service', 'Microsoft.Web/sites', 'Microsoft.Web/sites/slots',
      'Microsoft.Network/virtualNetworkGateways', 'Microsoft.Web/sites/config', 'Microsoft.Web/sites/slots/config'].includes(resourceType)) return false;
    return !plain(body) || (body.properties !== undefined && !plain(body.properties));
  }

  function invalidHiddenValues(resourceType, properties) {
    const config = resourceType === 'Microsoft.Cache/redis' ? properties?.redisConfiguration : null;
    if (config != null && !plain(config)) return envelopedError(400, 'InvalidRequestBody', 'Invalid redisConfiguration.');
    const connection = Object.entries(config ?? {}).find(([key, value]) => /storage-connection-string/i.test(key) && value != null && typeof value !== 'string');
    if (connection) return envelopedError(400, 'InvalidRequestBody', `The value of properties.redisConfiguration.${connection[0]} must be a string.`);
    const field = resourceType === 'Microsoft.ApiManagement/service' && ['certificates', 'hostnameConfigurations'].find(name => properties?.[name] != null
      && !(Array.isArray(properties[name]) && properties[name].every(item => plain(item)
        && ['certificatePassword', 'encodedCertificate'].every(key => item[key] == null || typeof item[key] === 'string'))));
    return field ? envelopedError(400, 'InvalidParameters', `Invalid certificate data in ${field}.`) : null;
  }

  // A tag update names a resource in any case; policy and the store see the name it was made with.
  const routeAsStored = (route, { id, resourceGroupName = route.resourceGroupName }) => ({ ...route, resourceGroupName, typePath: id.slice(-route.typePath.length) });

  function patchAccount({ providerRoute, apiVersion, body, resourceType }) {
    const entry = patchableAccounts[resourceType];
    const { label, fields, skus, properties: allowed, identity: identityAllowed = false } = entry;
    const gap = message => ({ status: 501, body: { error: { code: 'GlobalStackRouteNotImplemented', message, details: [{
      code: 'ExplicitGap', message: fields ? `Unsupported local ${label} PATCH request.` : `Capture Azure ${label} PATCH behavior before extending this local subset.` }] } } });
    // Reuse the PUT path's API-version error; it returns before any mutation.
    if (!apiVersion) return putProviderResource({ providerRoute, apiVersion, body: {} });
    const vault = resourceType === 'Microsoft.KeyVault/vaults';
    const invalid = (message, vaultCode) => envelopedError(400, vault && vaultCode ? vaultCode : 'InvalidRequestBody', message);
    if (!plain(body)) return invalid('PATCH requires a JSON object.', body === null ? 'InvalidResource' : 'InvalidRequestContent');
    const inputError = checksResourceEnvelope(resourceType) && validateResourceInputs(resourceType, body);
    if (inputError) return inputError;
    const storageError = validateAzureFilesPayload(resourceType, body);
    if (storageError) return storageError;
    const keys = entry.keys ?? (fields ? ['tags', 'properties']
      : ['location', 'tags', 'sku', 'kind', 'properties', ...(identityAllowed ? ['identity'] : [])]);
    if (isRegistryChild(resourceType)) {
      const given = value => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null));
      body = given(body);
      if (plain(body.properties)) body.properties = given(body.properties);
      // The registry keeps the status when it does not know the new one.
      if (resourceType === webhookType && typeof body.properties?.status === 'string' && !['enabled', 'disabled'].includes(body.properties.status)) delete body.properties.status;
    }
    // Members that are ignored when they are null. Any other null member is refused below.
    const ignored = [...(resourceType === 'Microsoft.Storage/storageAccounts' ? ['sku'] : []), ...(fields ? [] : ['properties']),
      ...(checksResourceEnvelope(resourceType) ? ['identity', 'tags'] : [])];
    body = Object.fromEntries(Object.entries(body).filter(([key, value]) => value !== null || !ignored.includes(key)));
    if (body.tags !== undefined && !(plain(body.tags) && Object.values(body.tags).every(value => typeof value === 'string'))) {
      return invalid('PATCH tags must be an object of string values.');
    }
    for (const key of ['properties', 'sku', 'identity']) {
      if (body[key] !== undefined && !plain(body[key])) {
        return invalid(`PATCH ${key} must be an object.`, key === 'properties' ? 'InvalidRequestContent' : undefined);
      }
    }
    for (const key of ['location', 'kind']) {
      if (body[key] !== undefined && typeof body[key] !== 'string') return invalid(`PATCH ${key} must be a string.`);
    }
    const cleared = Object.keys(body).find(key => body[key] === null);
    if (cleared !== undefined) return invalid(`PATCH ${cleared} must not be null.`);
    const cluster = resourceType === 'Microsoft.ContainerService/managedClusters';
    const sqlDatabase = resourceType === 'Microsoft.Sql/servers/databases';
    const shareError = validateShareBody(resourceType, body);
    if (shareError) return shareError;
    if (serverTypes.has(resourceType) || resourceType === 'Microsoft.EventHub/namespaces') {
      // A new SKU of these types is not implemented, but one that cannot be valid gets the answer of a PUT.
      const stored = storedResource(operationId({ kind: 'resource', providerRoute }));
      const sku = stored && body.sku && { name: stored.sku?.name, ...body.sku };
      const skuError = sku?.name && (serverTypes.has(resourceType) ? validateServerSku({ sku }, stored) : validateNamespaceSku(resourceType, { sku }, stored));
      if (skuError) return skuError;
    }
    if (!Object.keys(body).every(key => keys.includes(key)) || (cluster && !Object.hasOwn(body, 'tags'))) {
      if (cluster) return gap('Managed cluster PATCH supports only tags.');
      if (label === 'file share') return gap('Local file share PATCH supports only properties.');
      return gap(fields && !entry.keys ? `Local ${label} PATCH supports only tags and properties.`
        : `Only tags and the modeled account properties can be changed by local ${label} PATCH.`);
    }
    body.properties ??= {};
    if (checksResourceEnvelope(resourceType)) {
      const withoutNulls = value => Array.isArray(value) ? value.map(withoutNulls)
        : plain(value) ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null).map(([key, item]) => [key, withoutNulls(item)])) : value;
      const sent = body.properties;
      const { networkAcls, ...others } = sent;
      body.properties = vault ? withoutNulls(sent) : { ...others, ...(networkAcls != null && { networkAcls: withoutNulls(networkAcls) }) };
      // One that held only nulls changes nothing.
      for (const key of ['networkAcls', 'sku']) {
        if (plain(sent[key]) && Object.keys(sent[key]).length && !Object.keys(body.properties[key]).length) delete body.properties[key];
      }
    }
    if (!fields) {
      for (const [key, value] of Object.entries(body.properties)) {
        if (!Object.hasOwn(allowed, key)) return gap(`Local ${label} PATCH supports only ${Object.keys(allowed).join(', ')}.`);
        if (allowed[key](value)) continue;
        return value === null ? gap(`Clearing ${key} by ${label} PATCH is not implemented.`) : invalid(`Invalid ${label} PATCH property '${key}'.`);
      }
    }
    const hidden = invalidHiddenValues(resourceType, body.properties);
    if (hidden) return hidden;
    let existing = storedResource(operationId({ kind: 'resource', providerRoute }));
    if (!existing) {
      const notFound = azureNotFoundFor({ method: 'GET', resourceType, providerRoute, store });
      return { status: notFound.status, body: { error: { code: notFound.code, message: notFound.message, details: [] } } };
    }

    const postgres = resourceType === 'Microsoft.DBforPostgreSQL/flexibleServers';
    const allowLogin = (postgres && !existing.properties.administratorLogin)
      || ((postgres || resourceType === 'Microsoft.DBforMySQL/flexibleServers')
        && body.properties.administratorLogin === existing.properties.administratorLogin);
    if (fields && fields !== '*' && Object.keys(body.properties).some(key =>
      !fields.includes(key) && !(allowLogin && key === 'administratorLogin'))) {
      return gap(`Local ${label} PATCH supports only ${fields.join(', ')}.`);
    }
    if (resourceType === 'Microsoft.Cdn/profiles/afdEndpoints' && body.properties.enabledState !== undefined
      && !['Enabled', 'Disabled'].includes(body.properties.enabledState)) {
      return (body.properties.enabledState === null ? gap : invalid)('Endpoint enabledState must be Enabled or Disabled.');
    }
    if (body.location !== undefined && body.location !== existing.location) return gap(`Changing the ${label} location by PATCH is not implemented.`);
    const storage = resourceType === 'Microsoft.Storage/storageAccounts';
    const namespace = resourceType === 'Microsoft.EventHub/namespaces';
    const sku = namespace && body.sku ? { name: existing.sku?.name, ...body.sku } : body.sku;
    // A type without a field list may have stored a null SKU member, and sends it back.
    if (Object.entries(body.sku ?? {}).some(([key, value]) => (entry.keys || value !== null) && (key === 'capacity' ? !Number.isInteger(value)
      : ['name', 'tier', 'family', 'size'].includes(key) && typeof value !== 'string'))) {
      return invalid(`Invalid ${label} SKU.`);
    }
    if (entry.keys && sku && !Object.entries(sku).every(([key, value]) =>
      key === 'capacity' ? value >= 0 : ['name', 'tier', 'family', 'size'].includes(key))) {
      return gap(`Invalid ${label} SKU.`);
    }
    if (!entry.keys && sku && !('name' in sku && Object.keys(sku).every(key =>
      key === 'name' || namespace && key === 'capacity' || (skus || namespace) && key === 'tier' && sku.tier === sku.name
        || storage && key === 'tier' && sku.tier === withTier({ name: sku.name }).tier)
      && (skus ? skus.includes(sku.name) : sku.name === existing.sku?.name || storage && canChangeStorageSku(existing, sku.name)))) {
      return gap(skus ? `Registry PATCH supports only ${skus.join(', ')} SKUs.` : `Changing the ${label} SKU by PATCH is not implemented.`);
    }
    if (body.kind !== undefined && body.kind !== existing.kind) return gap(`Changing the ${label} kind by PATCH is not implemented.`);
    const vaultSku = vault ? body.properties?.sku?.name : undefined;
    if (vaultSku != null && typeof vaultSku !== 'string') return envelopedError(400, 'BadRequest', 'The key vault sku is invalid.');
    if (vault || resourceType === 'Microsoft.Cache/redis') {
      const merged = mergePatch(existing.properties, body.properties);
      const refused = capturedProviderValidation({ store, stored: existing, method: 'PUT', resourceType, providerRoute, apiVersion,
        body: { location: existing.location, tags: body.tags ?? existing.tags, properties: merged, ...(vault ? { sku: merged.sku } : {}) } });
      if (refused) return refused;
    }
    // Everything above leaves the provisioning of the resource where it is.
    existing = store.getResource(providerRoute);
    const state = existing.properties.provisioningState;
    if (state === 'Failed') return envelopedError(409, 'Conflict', `Cannot PATCH the ${label} because provisioning failed.`);
    if (state !== 'Succeeded') return gap(`PATCH of a ${label} that is still provisioning is not implemented.`);
    // Secrets are not merged in, so that the write below sees which ones the PATCH gave.
    const base = writeOnlyProperties.has(resourceType.toLowerCase()) ? readableResource(existing).properties : existing.properties;
    const properties = resourceType === webhookType ? { ...existing.properties, ...store.registryWebhooks.get(existing.id.toLowerCase()), ...body.properties }
      : fields ? mergePatch(base, body.properties) : body.properties;
    if (storage && properties.networkAcls) {
      properties.networkAcls = mergePatch(existing.properties.networkAcls, properties.networkAcls);
    }
    // The store keeps omitted properties, but resend location, SKU and kind so
    // an update cannot clear them. Data-plane state is keyed by account and kept.
    const result = putProviderResource({ providerRoute, apiVersion, policyBase: existing, body: {
      location: existing.location, tags: body.tags ?? existing.tags, kind: existing.kind, properties,
      sku: vault ? properties.sku
        : entry.keys && sku ? { ...(sku.name === undefined || sku.name === existing.sku?.name || sqlDatabase && sku.name === existing.properties.currentServiceObjectiveName ? existing.sku : {}), ...sku }
        : namespace && body.sku ? { ...existing.sku, ...body.sku }
        : storage ? withTier(body.sku ? { ...existing.sku, ...body.sku } : existing.sku)
        : skus && body.sku && body.sku.name !== existing.sku?.name ? body.sku : existing.sku,
      ...(body.identity !== undefined ? { identity: body.identity } : existing.identity ? { identity: existing.identity } : {}),
    } });
    if (result.status >= 400) return result;
    return { status: resourceType === replicationType ? 201 : 200, body: store.getResource(providerRoute) };
  }

  const privateRecordTypes = ['SOA', 'A', 'AAAA', 'CNAME', 'MX', 'PTR', 'SRV', 'TXT'];

  function environmentApps(environment) {
    return store.resources.ofType('Microsoft.App/containerApps').filter(({ properties }) =>
      (properties.managedEnvironmentId ?? properties.environmentId)?.toLowerCase() === environment.id.toLowerCase());
  }

  function mergePatch(current, patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
    if (!current || typeof current !== 'object' || Array.isArray(current)) return patch;
    const merged = { ...current, ...patch };
    for (const key of Object.keys(patch)) merged[key] = mergePatch(current[key], patch[key]);
    return merged;
  }

  function componentSecretNames(body) {
    const fields = body?.properties;
    if (fields?.secrets == null) return body;
    const secrets = Array.isArray(fields.secrets) ? fields.secrets.map(secret => ({ name: secret?.name })) : [];
    return { ...body, properties: { ...fields, secrets } };
  }

  function databaseSettingRequest(providerRoute, setting, method, body, apiVersion) {
    const parts = providerRoute.typePath.split('/');
    const resourceType = `Microsoft.Sql/servers/databases/${setting}`;
    const { name, patch } = databaseSettings[setting];
    const write = method === 'PUT' || (patch && method === 'PATCH');
    const db = store.resources.get(operationId({ kind: 'resource', providerRoute: parentRoute(providerRoute) }).toLowerCase());
    if (!db || isCollectionRoute(providerRoute) || !validDatabaseSettingName(setting, parts.at(-1))) {
      return envelopedError(404, 'ResourceNotFound', 'The database setting was not found.');
    }
    const settings = db.globalstack.databaseSettings ?? {};
    const id = `${db.id}/${setting}/${name}`;
    if (method !== 'GET' && !write) {
      return envelopedError(405, 'MethodNotAllowed', 'Unsupported database setting operation.');
    }
    let properties = databaseSettingProperties(setting, method, body?.properties, settings[setting]);
    if (method !== 'GET') {
      const invalid = () => envelopedError(400, 'BadRequest', 'Invalid database setting properties.');
      if (!properties || Object.keys(body).length !== 1) return invalid();
      const gate = policyGate({ id, type: resourceType, apiVersion, body: { properties },
        name: parts.filter((_, index) => index % 2 === 1).join('/') });
      if (gate.error) return gate.error;
      if (gate.changed) properties = databaseSettingProperties(setting, 'PUT', gate.view.properties);
      if (!properties) return invalid();
      store.change(db, { globalstack: { ...db.globalstack, databaseSettings: { ...settings, [setting]: properties } } });
    }
    return { status: 200, body: { id, name, type: resourceType, properties } };
  }

  const maskRefused = property => envelopedError(400, 'InvalidRequestContent',
    `The value of ${property} cannot be kept for this write. Send the secret again.`);

  function putProviderResource(request) {
    try { return store.atomic(() => writeProviderResource(request)); } catch (error) { return refusalAnswer(error); }
  }
  // policyBase is the stored resource a PATCH merges into: Azure evaluates policy on the resulting resource.
  function writeProviderResource({ providerRoute, apiVersion, body, policyAction, ifMatch, policyBase = null, tagUpdate = false, provisioningFault = null, direct = false, caller = null, homeReplication = false }) {
    providerRoute = normalizeProviderRoute(providerRoute);
    if (!providerRoute) return { status: 400, body: { error: { code: 'InvalidResourceType', message: 'The resource type is not valid.' } } };
    const resourceType = `${providerRoute.providerNamespace}/${providerRoute.typePath.split('/').filter((_, index) => index % 2 === 0).join('/')}`;
    if (detached && ((detached.compute && computePlane.owns(resourceType) && resourceType !== 'Microsoft.Compute/disks')
      || (detached.containers && containerGroupPlane.owns(resourceType))
      || (detached.migration && resourceType.startsWith('Microsoft.DataMigration/'))
      || (detached.functions && resourceType === 'Microsoft.EventGrid/systemTopics/eventSubscriptions'
        && body?.properties?.destination?.endpointType === 'AzureFunction')
      || (resourceType === 'Microsoft.KeyVault/vaults' && recoversVault(body))
      || resourceType.startsWith('Microsoft.KeyVault/vaults/'))) {
      return previewRefusal(`Cannot preview ${resourceType} with its runtime effects. Deploy to a separate local instance.`);
    }
    if (resourceType === monitorScopeType || resourceType === monitorLinkType) {
      const error = plain(body) ? validateMonitorEnvelope(resourceType, body) : envelopedError(400, 'BadRequest', 'Expected a JSON object body.');
      if (error) return error;
      let settings = body.properties?.accessModeSettings;
      if (plain(settings)) {
        const { queryAccessMode, ingestionAccessMode, exclusions = null } = settings;
        settings = { queryAccessMode, ingestionAccessMode, exclusions: typeof exclusions === 'string' ? [] : exclusions };
      }
      const linkedId = body.properties?.linkedResourceId;
      // Only an ID of the right length, since a long one takes quadratic time.
      const wellFormed = typeof linkedId === 'string' && /^(\/[^/]+){8}$/.test(linkedId);
      body = resourceType === monitorLinkType ? { properties: { linkedResourceId: wellFormed ? canonicalResourceId(linkedId) : linkedId } }
        : { location: body.location == null ? policyBase?.location : 'global', tags: body.tags, properties: settings == null ? undefined : { accessModeSettings: settings } };
    }
    // Redis and API Management have their own errors for null properties.
    if (invalidResourceBody(resourceType, body) && !(['Microsoft.Cache/redis', 'Microsoft.ApiManagement/service'].includes(resourceType) && body?.properties === null)) {
      return envelopedError(400, 'BadRequest', 'The request body and properties must be objects.');
    }
    if (checksResourceEnvelope(resourceType) && !plain(body)) return envelopedError(400, 'InvalidRequestContent', 'The request body must be an object.');
    const atSubscription = isSubscriptionRole(providerRoute);
    const outside = profile?.refusedWrite(resourceType, body, !atSubscription);
    if (outside) return outside;
    const scope = providerRoute.scopeId ?? '/subscriptions/' + providerRoute.subscriptionId +
      (providerRoute.resourceGroupName ? '/resourceGroups/' + providerRoute.resourceGroupName : '');
    if (resourceType.toLowerCase() === 'microsoft.authorization/locks') {
      return managementLock(store, 'PUT', scope, providerRoute.typePath.split('/')[1], body);
    }
    const blocked = lockedOperation(store, 'PUT', scope + '/providers/' + providerRoute.providerNamespace + '/' + providerRoute.typePath);
    if (blocked) return blocked;
    const virtualNetwork = resourceType === 'Microsoft.Network/virtualNetworks';
    if ((virtualNetwork || resourceType === 'Microsoft.Network/virtualNetworks/subnets') && (!body || typeof body !== 'object' || Array.isArray(body))) {
      return envelopedError(400, 'InvalidRequestFormat', 'A virtual network or subnet requires an object body.');
    }
    const shareError = policyBase ? null : validateShareBody(resourceType, body);
    if (shareError && apiVersion) {
      const gate = plain(body) && (body.properties === undefined || plain(body.properties)) && policyGate({ id: scope + '/providers/' + resourceType.split('/')[0] + '/' + providerRoute.typePath,
        type: resourceType, name: providerRoute.typePath.split('/').filter((_, index) => index % 2 === 1).join('/'), body, apiVersion });
      if (gate?.error) return gate.error;
      // As for the other storage children, the state of the account comes first.
      const account = storageAccountParentRoute(providerRoute), state = account && store.resourceProvisioningState(account);
      return state && state !== 'Succeeded' ? storageAccountNotProvisioned() : shareError;
    }
    const vaultObject = resourceType === 'Microsoft.KeyVault/vaults/keys' || resourceType === 'Microsoft.KeyVault/vaults/secrets';
    if (vaultObject && (!body || typeof body !== 'object' || Array.isArray(body))) {
      return envelopedError(400, 'BadRequest', 'A Key Vault key or secret requires an object body.');
    }
    const setting = databaseSetting(providerRoute);
    if (setting) {
      if (typeof apiVersion !== 'string' || !apiVersion) return envelopedError(400, 'InvalidTemplate', 'A resource requires its apiVersion.');
      return databaseSettingRequest(providerRoute, setting, 'PUT', body, apiVersion);
    }
    const capability = capabilityForResourceType(resourceType);
    const tableType = 'Microsoft.DocumentDB/databaseAccounts/tables';
    const throughputSetting = cosmosThroughputTypes.has(resourceType) && /\/default$/i.test(providerRoute.typePath);
    if (capability && !throughputSetting && !providerRoute.scopeId && !storedResourceType(resourceType)) {
      return { status: 501, body: { error: { code: 'GlobalStackResourceTypeNotEmulated',
        message: `GlobalStack does not emulate Azure resource type ${resourceType}.` } } };
    }
    // Returned below, after the types that have their own error for it, but before a policy can turn the body into an object.
    const malformed = plain(body) ? null : envelopedError(400, resourceType.startsWith('Microsoft.Network/') ? 'InvalidRequestFormat'
      : /^Microsoft\.(EventHub|ServiceBus)\/namespaces\//.test(resourceType) ? 'RequestJsonDeserializationFailure' : 'InvalidRequestContent', 'The request body must be an object.');
    if (providerRoute.scopeId && !atSubscription) {
      const scopeRoute = providerRouteFromResourceId(providerRoute.scopeId);
      if (!scopeRoute || !(store.getResource(scopeRoute)
        || resourceType === 'Microsoft.Authorization/roleAssignments' && searchRouter?.resolveIndexScope(scopeRoute))) {
        return { status: 404, body: { error: { code: 'ResourceNotFound', message: 'The extension resource scope was not found.', details: [] } } };
      }
      if (resourceType === 'Microsoft.EventGrid/eventSubscriptions') {
        body = { ...body, properties: { ...body?.properties, scope } };
      }
    }
    if (resourceType === 'Microsoft.Authorization/roleAssignments' && body?.properties) {
      body = { ...body, properties: { ...body.properties, scope } };
      const existing = store.resources.get(`${scope}/providers/${resourceType}/${providerRoute.typePath.split('/')[1]}`.toLowerCase());
      const immutable = assignmentUpdateProblem(existing, body.properties);
      if (immutable) return immutable;
      // Resource groups and resources accept a second assignment, which Azure refuses too.
      if (atSubscription && !existing && store.resources.linkedTo(assignmentKey(body)).length > 0) {
        return envelopedError(409, 'RoleAssignmentExists', 'The role assignment already exists.');
      }
    }
    if (!apiVersion) {
      return {
        status: 400,
        body: {
          error: {
            code: 'MissingApiVersionParameter',
            message: 'The api-version query parameter (?api-version=) is required for all requests.',
            details: [{
              code: 'GlobalStackStrictAzureSurface',
              message: 'GlobalStack rejects incomplete ARM-shaped requests instead of inventing a successful response.',
            }],
          },
        },
      };
    }
    if (!capability) {
      return {
        status: 501,
        body: {
          error: {
            code: 'GlobalStackResourceTypeNotEmulated',
            message: `GlobalStack does not emulate Azure resource type ${resourceType}.`,
            details: [{
              code: 'ExplicitGap',
              message: 'Add this exact resource type to the capability registry, bind a real emulator or metadata facade, and add conformance tests before returning success.',
            }],
          },
        },
      };
    }

    if (!atSubscription && !store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
      return {
        status: 404,
        body: {
          error: {
            code: 'ResourceGroupNotFound',
            message: `Resource group '${providerRoute.resourceGroupName}' could not be found.`,
            details: [],
          },
        },
      };
    }

    if (resourceType === 'Microsoft.ManagedIdentity/userAssignedIdentities' && typeof body?.location === 'string') {
      const location = body.location.toLowerCase().replaceAll(' ', '');
      const existing = store.getResource(providerRoute);
      if (location && typeof existing?.location === 'string' && existing.location.toLowerCase().replaceAll(' ', '') !== location) {
        return { status: 409, body: { error: { code: 'InvalidResourceLocation',
          message: `The identity already exists in location '${existing.location}'.` } } };
      }
      body = { ...body, location };
    }
    const resourceId = `${providerRoute.scopeId ?? `/subscriptions/${providerRoute.subscriptionId}/resourceGroups/${providerRoute.resourceGroupName}`}/providers/${providerRoute.providerNamespace}/${providerRoute.typePath}`;
    let deletedVault, recovery;
    if (resourceType === 'Microsoft.KeyVault/vaults') {
      const name = providerRoute.typePath.split('/')[1]?.toLowerCase();
      if (plain(body?.properties)) {
        const properties = { ...body.properties };
        for (const key of ['enablePurgeProtection', 'softDeleteRetentionInDays']) if (properties[key] === null) delete properties[key];
        body = { ...body, properties };
      }
      store.expireDeleted(store.deletedVaults, name);
      deletedVault = store.deletedVaults.get(name);
      const recovering = !policyBase && recoversVault(body);
      const refused = (recovering || deletedVault) && validateResourceInputs(resourceType, body, direct);
      if (refused) return refused;
      if (recovering) {
        // Not getResource, which moves the provisioning on.
        const live = store.resources.get(resourceId.toLowerCase());
        if (live) return { status: 200, body: structuredClone(live) };
        if (!deletedVault) return nothingToRecover;
        recovery = store.vaultRecovery.get(deletedVault);
        delete body.properties.createMode;
      }
      if (deletedVault && (!recovering || recovery && deletedVault.properties.vaultId.toLowerCase() !== resourceId.toLowerCase())) return deletedVaultConflict;
      if (recovery) {
        if (typeof recovery.resource.properties?.sku?.name !== 'string') return envelopedError(400, 'BadRequest', 'The key vault sku is invalid.');
        const { globalstack, ...resource } = structuredClone(recovery.resource);
        const { lifecycleState: _ended, ...kept } = globalstack ?? {};
        const { error: _error, ...properties } = resource.properties;
        body = { ...resource, tags: body.tags ?? {}, properties: { ...properties, provisioningState: 'Succeeded' }, globalstack: kept };
        // Policy may change no more than the tags, as they are all that the request gives.
        tagUpdate = true;
      }
    }
    const supportsThroughput = cosmosThroughputTypes.has(resourceType + '/throughputSettings');
    if (supportsThroughput && body?.properties) {
      // Options apply at creation: a later write without them keeps what is stored, and policy sees the kept ones.
      const { options } = body.properties;
      if (options != null && (typeof options !== 'object' || Array.isArray(options))) return envelopedError(400, 'BadRequest', 'Cosmos DB options must be an object.');
      if (options?.throughput === undefined && options?.autoscaleSettings == null) {
        const stored = store.resources.get(resourceId.toLowerCase())?.properties?.options;
        if (stored) body = { ...body, properties: { ...body.properties, options: stored } };
      }
    }
    // A PATCH was checked before it was merged, so older stored values do not block it.
    const hidden = policyBase ? null : invalidHiddenValues(resourceType, body?.properties);
    if (hidden) return hidden;
    const keepStored = (properties, key, value) => { if (value === undefined) delete properties[key]; else properties[key] = structuredClone(value); };
    const redis = resourceType === 'Microsoft.Cache/redis';
    const redisInput = redis && body.properties?.redisConfiguration;
    const redisStored = redis && store.resources.get(resourceId.toLowerCase());
    if (redis && body.properties) {
      const stored = redisStored?.properties.redisConfiguration;
      // Null keeps what is stored, as if it was left out.
      if (redisInput === null) delete body.properties.redisConfiguration;
      const binding = 'storage-subscription-id';
      if (redisInput && stored) {
        const config = { ...redisInput };
        if (!Object.hasOwn(config, binding) && Object.hasOwn(stored, binding)) config[binding] = stored[binding];
        if (config[binding] === stored[binding]) {
          for (const [key, value] of Object.entries(stored)) {
            if (/storage-connection-string/i.test(key) && value === '' && config[key] == null) config[key] = '';
          }
        }
        body = { ...body, properties: { ...body.properties, redisConfiguration: config } };
      }
      const prepared = withStoredWriteOnly(resourceType, body, redisStored);
      if (prepared.refused) return maskRefused(prepared.refused);
      body = prepared.body;
    }
    if (resourceType === 'Microsoft.ApiManagement/service') {
      const stored = store.resources.get(resourceId.toLowerCase())?.properties;
      for (const field of ['certificates', 'hostnameConfigurations']) {
        const list = body.properties?.[field];
        // A PATCH of something else resends the stored list, which an earlier version may have checked less.
        if (policyBase && list != null && isDeepStrictEqual(list, stored?.[field])) continue;
        if (list === null) keepStored(body.properties, field, stored?.[field]);
        const previous = stored?.[field];
        if (!list || !Array.isArray(previous)) continue;
        // First the entries that are the same but for the hidden values, then by identifier. Each stored entry is used once.
        const visible = item => JSON.stringify({ ...item, certificatePassword: undefined, encodedCertificate: undefined },
          (_, value) => (plain(value) ? Object.fromEntries(Object.entries(value).filter(([, item]) => item != null).sort(([a], [b]) => (a < b ? -1 : 1))) : value));
        const same = new Map(), used = new Set(), found = new Map();
        for (const [index, old] of previous.entries()) {
          const key = visible(old);
          if (same.has(key)) same.get(key).add(index); else same.set(key, new Set([index]));
        }
        const take = (index, position) => { found.set(index, previous[position]); used.add(position); };
        const keys = list.map(visible);
        for (const [index, key] of keys.entries()) if (same.get(key)?.delete(index)) take(index, index);
        for (const [index, key] of keys.entries()) {
          const [position] = found.has(index) ? [] : same.get(key) ?? [];
          if (position !== undefined) { same.get(key).delete(position); take(index, position); }
        }
        // Exact identifiers choose before a subject, which several entries can share.
        for (const exact of [true, false]) for (const [index, item] of list.entries()) {
          const matches = (old, position) => {
            if (used.has(position)) return false;
            const [sent, kept] = [item.certificate?.thumbprint, old?.certificate?.thumbprint];
            if (sent && kept && sent !== kept) return false;
            if ((item.hostName ?? null) !== (old?.hostName ?? null) || !item.hostName && (item.storeName ?? null) !== (old?.storeName ?? null)) return false;
            if (exact) return Boolean(sent) && sent === kept;
            if (item.hostName) return true;
            const [mine, theirs] = [item.certificate ?? {}, old?.certificate ?? {}];
            for (const key of ['thumbprint', 'subject']) if (mine[key] && theirs[key]) return mine[key] === theirs[key];
            if (mine.thumbprint || mine.subject || theirs.thumbprint || theirs.subject) return false;
            return position === index;
          };
          if (!found.has(index)) {
            const position = index < previous.length && matches(previous[index], index) ? index : previous.findIndex(matches);
            if (position >= 0) take(index, position);
          }
          if (exact) continue;
          const match = found.get(index);
          for (const key of ['certificatePassword', 'encodedCertificate']) {
            if (item[key] == null && match?.[key] != null) item[key] = match[key];
          }
        }
      }
    }
    if (resourceType === 'Microsoft.Web/sites' || resourceType === 'Microsoft.Web/sites/slots') {
      const config = body.properties?.siteConfig;
      const error = config == null ? null : validateSiteSettings(config, isWebAppKind(typeof body.kind === 'string' ? body.kind : undefined));
      if (error) return error;
      if (config) {
        // A slot write without a kind takes the kind of its app.
        const site = store.resources.get(resourceId.toLowerCase()), app = store.resources.get(resourceId.toLowerCase().replace(/\/slots\/[^/]+$/, ''));
        const webApp = isWebAppKind(typeof body.kind === 'string' ? body.kind : app?.kind);
        preserveSiteSettings(config, site?.properties.siteConfig, webApp);
      }
      // Null keeps what is stored.
      if (config === null && store.resources.get(resourceId.toLowerCase())?.properties.siteConfig != null) delete body.properties.siteConfig;
    }
    if (resourceType === monitorScopeType) body.tags ??= store.resources.get(resourceId.toLowerCase())?.tags ?? {};
    if (!policyBase) body = withKeptShareProtocol(resourceType, resourceId, body);
    const registryChild = isRegistryChild(resourceType);
    if (registryChild) {
      const checked = validateRegistryChild(resourceType, resourceId, body);
      if (checked.status) return checked;
      body = checked;
    }
    let write = { id: resourceId, type: resourceType, name: providerRoute.typePath.split('/').filter((_, index) => index % 2 === 1).join('/'),
      body: policyBase ? { ...policyBase, ...body, properties: { ...policyBase.properties, ...body.properties } } : body };
    // These writes ask policy themselves, once, with what they store.
    const siteSettings = /^Microsoft\.Web\/sites(\/slots)?\/config$/.test(resourceType) && /\/config\/(web|appsettings|connectionstrings|azurestorageaccounts)$|\/sites\/[^/]+\/config\/slotconfignames$/i.test(resourceId);
    if (!siteSettings) write = withKeptZones(withKeptSettings(store, providerRoute, write));
    if (resourceType === 'Microsoft.ContainerRegistry/registries') {
      // Computed on read, like the login server.
      const { dataEndpointHostNames: supplied, ...properties } = write.body?.properties ?? {};
      if (supplied !== undefined) write.body = { ...write.body, properties };
    }
    const tagsOnly = policyBase && (resourceType === 'Microsoft.ContainerService/managedClusters' || resourceType.startsWith('Microsoft.Network/')
      || (resourceType === monitorScopeType && body.properties == null));
    if (tagsOnly || tagUpdate) {
      write.body = withoutGatewaySecrets(withoutClusterCredentials({ ...write.body, type: resourceType }));
      const preview = policyGate({ ...write, apiVersion, dryRun: true });
      // The real evaluation records a denial.
      if (preview.error && preview.error.status !== 403) return preview.error;
      if (preview.changed && !isDeepStrictEqual({ ...policy.viewForWrite(write), tags: null }, { ...preview.view, tags: null })) {
        const invalid = recovery && validateResourceInputs(resourceType, preview.view);
        if (invalid) return invalid;
        return { status: 501, body: { error: { code: 'GlobalStackPolicyEffectNotSupported', message: 'A policy changes more than the tags of this resource, which a tag PATCH does not support.' } } };
      }
    }
    const namesNoPlan = [undefined, null, ''].includes(body?.properties?.serverFarmId);
    const gate = siteSettings ? {} : policyGate({ ...write, apiVersion });
    if (gate.error) return gate.error;
    if (gate.changed && malformed) return malformed;
    if (gate.changed) {
      if (resourceType === monitorScopeType || resourceType === monitorLinkType) {
        if (resourceType === monitorLinkType || !isDeepStrictEqual({ ...policy.viewForWrite(write), tags: null }, { ...gate.view, tags: null })) {
          return envelopedError(501, 'GlobalStackPolicyEffectNotSupported', 'A policy can only change the tags of a private link scope.');
        }
        const error = validateMonitorEnvelope(resourceType, { tags: gate.view.tags });
        if (error) return error;
      }
      const accountKey = resourceType === 'Microsoft.App/managedEnvironments/storages' && body.properties?.azureFile?.accountKey;
      const answered = policy.bodyFromView(body, gate.view);
      const merged = write.kept ? withoutKeptSettings(answered, body, write) : { body: answered };
      if (merged.error) return merged.error;
      body = merged.body;
      if (accountKey) body.properties.azureFile = { ...body.properties.azureFile, accountKey };
      if (registryChild) {
        // Without the private callback values, the policies must give the same readable fields.
        const readable = value => appSecretMetadata(resourceType, value);
        const same = () => {
          try { return isDeepStrictEqual(readable(policyGate({ ...write, body: readable(write.body), apiVersion, dryRun: true }).view), readable(gate.view)); }
          catch { return false; /* an expression that needs one of the values */ }
        };
        const checked = validateRegistryChild(resourceType, resourceId, body);
        if (checked.status) return checked;
        // A value that would be replaced by a default was not the one the policies judged.
        if (Object.entries(checked.properties).some(([key, value]) => !isDeepStrictEqual(value, body.properties[key])) || resourceType === webhookType && !same()) {
          return envelopedError(501, 'GlobalStackPolicyEffectNotSupported', 'A policy removes a setting of this resource, or changes it from its private callback values, which is not supported.');
        }
        body = checked;
      }
      // A policy can set a field too. What policy left alone was checked before or is stored.
      // Two levels reach individual tags, metadata entries and network rule lists.
      const differing = (now, before, depth = 0) => Object.fromEntries(Object.entries(now).filter(([key, value]) => !isDeepStrictEqual(value, before[key]))
        .map(([key, value]) => [key, depth < 2 && plain(value) && plain(before[key]) ? differing(value, before[key], depth + 1) : value]));
      if (policyBase && checksResourceEnvelope(resourceType)) {
        const error = validateResourceInputs(resourceType, differing(body, write.body));
        if (error) return error;
      }
      const difference = resourceType === 'Microsoft.Storage/storageAccounts/fileServices/shares' && differing(body, write.body);
      const changed = difference && (difference.properties ?? {});
      const invalid = difference && validateShareWrite(difference);
      if (invalid) return invalid;
      const kept = changed && store.resources.get(resourceId.toLowerCase())?.properties?.enabledProtocols;
      if (kept != null && changed.enabledProtocols != null && changed.enabledProtocols !== kept) {
        return envelopedError(400, 'InvalidHeaderValue', 'The share protocol cannot be changed.');
      }
    }
    const inputError = !policyBase && checksResourceEnvelope(resourceType) && validateResourceInputs(resourceType, body, direct);
    if (inputError) return inputError;
    if (virtualNetwork && !policyBase) {
      // Resolve PUT omissions before range and in-use checks so both see the same replacement as the store.
      const { subnets = body.subnets } = body.properties ?? {};
      const listed = { ...azureResourceType('Microsoft.Network', 'virtualNetworks'), ...providerCatalog?.['microsoft.network/virtualnetworks'] };
      if (subnets == null && !(typeof apiVersion === 'string' && acceptsApiVersion(listed, apiVersion))) {
        return envelopedError(400, 'InvalidApiVersionParameter', 'The API version is not supported for virtual networks.');
      }
      const removes = subnets === null || subnets === undefined && typeof apiVersion === 'string' && apiVersion <= '2023-09-01';
      const prefix = `${resourceId.toLowerCase()}/subnets/`;
      // Most writes have no stored subnet, and an empty list would search the store for them.
      if (removes && store.resources.has(resourceId.toLowerCase()) && store.resources.ofType('Microsoft.Network/virtualNetworks/subnets')
        .some(item => item.id.toLowerCase().startsWith(prefix))) {
        // A malformed body must not delete subnets.
        const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
        const valid = (keys, check) => keys.every(key => body.properties?.[key] == null || check(body.properties[key]));
        if (body.location != null && typeof body.location !== 'string'
          || body.tags != null && !plain(body.tags) || body.extendedLocation != null && !plain(body.extendedLocation)
          || !valid(['addressSpace', 'dhcpOptions', 'ddosProtectionPlan', 'bgpCommunities', 'encryption'], plain)
          || !valid(['virtualNetworkPeerings', 'ipAllocations'], Array.isArray)
          || !valid(['enableDdosProtection', 'enableVmProtection'], value => typeof value === 'boolean')
          || !valid(['privateEndpointVNetPolicies'], value => typeof value === 'string')
          || !valid(['flowTimeoutInMinutes'], Number.isInteger)) {
          return envelopedError(400, 'InvalidRequestContent', 'The virtual network has a field of the wrong type.');
        }
        body = { ...body, properties: { ...body.properties, subnets: [] } };
      }
    }
    // Policy has seen the request as sent, and may have named a plan.
    // Azure creates a consumption plan for a Function App that names none (captured: `<Region>LinuxDynamicPlan`, Y1, kind functionapp).
    let newPlan = null;
    if (resourceType === 'Microsoft.Network/applicationGateways' && body?.properties?.sslCertificates != null) {
      const given = body.properties.sslCertificates;
      if (!readableCertificates(given) || given.some(item => item.data != null || item.password != null)) {
        return envelopedError(400, 'InvalidRequestFormat', 'sslCertificates must be a list of certificates with unique names.');
      }
      // Reads leave these out, so writing back what was read must keep them.
      const previous = store.resources.get(resourceId.toLowerCase())?.properties.sslCertificates;
      const stored = new Map((readableCertificates(previous) ? previous : []).map(item => [item.name.toLowerCase(),
        { data: item.properties?.data ?? item.data, password: item.properties?.password ?? item.password, vaultId: item.properties?.keyVaultSecretId }]));
      // A list that an earlier version stored malformed reads as empty. Writing that back keeps it.
      const sslCertificates = !given.length && previous !== undefined && !readableCertificates(previous) ? previous : given.map(item => {
        const { data, password, vaultId } = stored.get(item.name.toLowerCase()) ?? {};
        const given = item?.properties ?? {};
        // New data comes with its own password. A new password alone is for the stored data.
        if (given.data != null || given.keyVaultSecretId != null && given.keyVaultSecretId !== vaultId) return item;
        return { ...item, properties: { ...given, ...(data != null && { data }), ...(given.password == null && password != null && { password }) } };
      });
      body = { ...body, properties: { ...body.properties, sslCertificates } };
    }
    const existingSecrets = writeOnlyProperties.has(resourceType.toLowerCase()) ? store.resources.get(resourceId.toLowerCase()) : undefined;
    if (resourceType === 'Microsoft.EventGrid/eventSubscriptions' && plain(body)) {
      const invalid = capturedProviderValidation({ method: 'PUT', resourceType, body, providerRoute });
      if (invalid) return invalid;
      const { destination, ...fields } = body;
      const properties = { ...body.properties };
      if (destination != null && properties.destination == null) properties.destination = destination;
      if (properties.deliveryWithResourceIdentity?.destination && !properties.destination && existingSecrets?.properties.destination) properties.destination = null;
      else if (properties.destination && !Object.hasOwn(properties, 'deliveryWithResourceIdentity') && existingSecrets?.properties.deliveryWithResourceIdentity) properties.deliveryWithResourceIdentity = null;
      body = { ...fields, properties };
    }
    if (!redis || gate.changed) {
      const config = redis && body.properties?.redisConfiguration;
      if (plain(config)) {
        // An unchanged inherited credential still belongs to its original destination after policy runs.
        body.properties.redisConfiguration = Object.fromEntries(Object.entries(config).filter(([key, value]) =>
          !(/storage-connection-string/i.test(key) && redisInput?.[key] == null && value != null && value !== ''
            && isDeepStrictEqual(value, redisStored?.properties.redisConfiguration?.[key]))));
      }
      const secrets = withStoredWriteOnly(resourceType, body, existingSecrets);
      if (secrets.refused) return maskRefused(secrets.refused);
      body = secrets.body;
    }
    const isSite = resourceType === 'Microsoft.Web/sites';
    const site = isSite && store.resources.get(resourceId.toLowerCase());
    const kind = body?.kind ?? site?.kind;
    if (isSite && body && typeof kind === 'string' && isFunctionAppKind(kind)) {
      const error = functionAppPropertiesError(body.properties);
      if (error) return envelopedError(400, 'ValidationError', error);
      if (namesNoPlan && canTakePlan(body) && isFunctionAppKind(site?.kind) && site.properties?.serverFarmId && [undefined, null, ''].includes(body.properties?.serverFarmId)) {
        body = { ...body, properties: { ...body.properties, serverFarmId: site.properties.serverFarmId } };
      }
    }
    const regional = isSite && !site && regionalFunctionPlan(providerRoute, body);
    if (regional) {
      const { linux, planRoute, id } = regional;
      // Read as stored: getResource would move the plan on.
      const existing = store.resources.get(id.toLowerCase());
      if (!existing) {
        newPlan = { route: planRoute, id,
          body: { location: body.location, kind: 'functionapp', sku: { name: 'Y1', tier: 'Dynamic', size: 'Y1', family: 'Y', capacity: 0 }, properties: { reserved: linux } } };
      }
      // An app without a plan is refused below. It cannot use another plan that has the name.
      if (!existing || existing.sku?.name === 'Y1' && planIsLinux(existing) === linux
        && typeof existing.location === 'string' && existing.location.replace(/\s/g, '').toLowerCase() === regional.short) {
        body = { ...body, properties: { ...(body.properties ?? {}), serverFarmId: existing?.id ?? id } };
      }
    }
    if (tagsOnly) {
      // A full write can replace children such as agent pools or subnets.
      const key = policyBase.id.toLowerCase(), { createdTime } = store.resourceTimestamps(key);
      const changedTime = store.nowIso(), changes = { tags: body.tags };
      if (resourceType === 'Microsoft.Network/virtualNetworkGateways') changes.etag = `W/"${randomUUID()}"`;
      if (resourceType === monitorScopeType) {
        changes.etag = store.monitorEtag(key, policyBase.etag);
        changes.systemData = { ...policyBase.systemData, lastModifiedAt: changedTime };
      }
      store.change(store.resources.get(key), changes);
      store.resourceTimes.set(key, { createdTime, changedTime });
      policyAfterWrite({ ...policyBase, tags: body.tags }, resourceType);
      if (resourceType === monitorScopeType) return { status: 200, body: store.getResource(providerRoute) };
      return { status: 200 };
    }
    if (isStaticSiteType(resourceType)) return putStaticSiteResource({ store, providerRoute, body, apiVersion, onResourcePut });
    if (computePlane.owns(resourceType)) {
      const result = computePlane.put({ providerRoute, apiVersion, body });
      if (result.status < 300 && typeof onResourcePut === 'function') {
        onResourcePut({ store, providerRoute, resourceType, body, apiVersion, capability, resource: result.body });
      }
      return result;
    }
    if (networkSecurityPlane.owns(resourceType)) {
      const result = networkSecurityPlane.put({ providerRoute, apiVersion, body });
      if (result.status < 300 && typeof onResourcePut === 'function') {
        onResourcePut({ store, providerRoute, resourceType, body, apiVersion, capability, resource: result.body });
      }
      return result;
    }
    if (containerGroupPlane.owns(resourceType)) {
      const result = containerGroupPlane.put({ providerRoute, apiVersion, body });
      if (result.status < 300 && typeof onResourcePut === 'function') {
        onResourcePut({ store, providerRoute, resourceType, body, apiVersion, capability, resource: result.body });
      }
      return result;
    }
    if (resourceType.toLowerCase().startsWith('microsoft.datafactory/')) {
      const prepared = prepareDataFactoryPut({ store, providerRoute, body });
      if (prepared.error) return prepared.error;
      ({ providerRoute, body } = prepared);
    }
    if (malformed && !throughputSetting && !supportsThroughput) return malformed;

    let keepRevision;
    const validationBeforeParentTypes = new Set([
      'Microsoft.DataMigration/services/projects',
      'Microsoft.NetApp/netAppAccounts/capacityPools/volumes',
      'Microsoft.Synapse/workspaces/sqlPools',
    ]);
    if (resourceType === 'Microsoft.App/containerApps') {
      const { template: sent } = body?.properties ?? {};
      if (Array.isArray(sent?.containers) && sent.containers.some(container => container?.env === null)) {
        // A client that sends null for no variables cannot read null back.
        const containers = sent.containers.map(container => container?.env === null ? { ...container, env: undefined } : container);
        body = { ...body, properties: { ...body.properties, template: { ...sent, containers } } };
      }
      // Azure keeps every revision suffix; a changed template that reuses one fails (captured 2026-11-18).
      if (!containerAppRevisionsByStore.has(store)) containerAppRevisionsByStore.set(store, new Map());
      const containerAppRevisions = containerAppRevisionsByStore.get(store);
      const key = `${providerRoute.subscriptionId}/${providerRoute.resourceGroupName}/${providerRoute.typePath}`.toLowerCase();
      if (!store.getResource(providerRoute)) containerAppRevisions.delete(key);
      const suffix = body?.properties?.template?.revisionSuffix;
      const history = containerAppRevisions.get(key) ?? new Map();
      const { revisionSuffix: _ignored, ...template } = body?.properties?.template ?? {};
      const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('base64');
      const revision = suffix && digest(suffix), content = digest(template);
      if (suffix && history.has(revision) && history.get(revision) !== content) {
        return { status: 400, body: { error: { code: 'ContainerAppOperationError', message: `Failed to provision revision for container app '${providerRoute.typePath.split('/')[1]}'. Error details: The following field(s) are either invalid or missing. Field 'template.revisionsuffix' is invalid with details: 'Invalid value: "${suffix}": revision with suffix ${suffix} already exists.';..` } } };
      }
      if (suffix) keepRevision = () => { history.set(revision, content); containerAppRevisions.set(key, history); };
    }
    // Template deployments write site settings through Microsoft.Web/sites/config children.
    if (/^Microsoft\.Web\/sites(\/slots)?\/config$/.test(resourceType)) {
      const applied = applyWebAppConfigWrite({ store, providerRoute, method: 'PUT', body, apiVersion, onResourcePut,
        evaluate: write => policyGate({ ...write, apiVersion }) });
      if (applied) return applied.refused ? maskRefused(applied.refused) : applied;
    }
    if (resourceType === 'Microsoft.Web/sites/slots') {
      const prepared = prepareSlotPut(store, providerRoute, body);
      if (prepared.error) return prepared.error;
      body = prepared.body;
    }
    const serverFarm = newPlan?.body ?? (resourceType === 'Microsoft.Web/sites' ? serverFarmFor(store, body.properties?.serverFarmId) : null);
    const referencesExistingServerFarm = Boolean(serverFarm);
    if (resourceType === 'Microsoft.Web/sites' && body.kind === undefined) {
      // Azure fills in a missing kind: the existing one, or a web app that matches the plan's operating system.
      body = { ...body, kind: missingSiteKind(store.getResource(providerRoute), serverFarm) };
    }
    if (resourceType === 'Microsoft.ApiManagement/service' && body?.sku?.name !== undefined
      && !['Developer', 'Basic', 'Standard', 'Premium', 'Consumption', 'Isolated', 'BasicV2', 'StandardV2', 'PremiumV2'].includes(body.sku.name)) {
      // Captured 2026-11-18: an unknown SKU name parses to enum value 0.
      return { status: 400, body: { error: { code: 'InvalidParameters', message: 'Invalid parameter: Invalid sku type `0`.', details: null } } };
    }
    if (resourceType === 'Microsoft.ApiManagement/service/apis/operations') {
      const properties = body.properties;
      if (!properties || typeof properties.displayName !== 'string' || !properties.displayName
        || !/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|TRACE|\*)$/i.test(properties.method ?? '')
        || typeof properties.urlTemplate !== 'string' || !properties.urlTemplate.startsWith('/')) {
        return { status: 400, body: { error: { code: 'ValidationError', message: 'An API operation requires displayName, an HTTP method and a URL template starting with /.' } } };
      }
      if (properties.urlTemplate.length > urlTemplateLimit) {
        return { status: 400, body: { error: { code: 'ValidationError', message: `The URL template of an API operation is at most ${urlTemplateLimit} characters long.` } } };
      }
    }
    if (/^Microsoft\.ApiManagement\/service\/(policies|apis\/policies|products\/policies|apis\/operations\/policies)$/.test(resourceType)) {
      const scope = { policies: 'service', 'products/policies': 'product', 'apis/policies': 'api', 'apis/operations/policies': 'operation' }[resourceType.slice('Microsoft.ApiManagement/service/'.length)];
      try { compilePolicy(body.properties?.value, { scope }); }
      catch (error) {
        if (!(error instanceof PolicyError)) throw error;
        return { status: 400, body: { error: policyValidationError(body.properties?.value, error) } };
      }
    }
    if (resourceType === 'Microsoft.CognitiveServices/accounts' && !cognitiveAccountKinds.has(String(body.kind ?? '').toLowerCase())) {
      return { status: 400, body: { error: { code: 'InvalidResourceProperties', message: `The account kind '${body.kind}' is not supported by this local Cognitive Services surface.` } } };
    }
    if (resourceType === 'Microsoft.CognitiveServices/accounts/deployments') {
      const model = deploymentModel(body.properties?.model);
      if (!cognitiveModel(model)) return { status: 400, body: { error: deploymentModelNotSupported(model) } };
      body.properties.model = model;
    }
    if (resourceType === 'Microsoft.Search/searchServices') {
      const error = validateSearchServiceName(providerRoute.typePath.split('/').at(-1));
      if (error) return { status: 400, body: { error } };
    }
    if (resourceType === 'Microsoft.Web/sites/slots/config' && (body?.properties === null || typeof body?.properties !== 'object' || Array.isArray(body.properties))) {
      return envelopedError(400, 'BadRequest', "Missing 'properties'");
    }
    if (throughputSetting || supportsThroughput) {
      // The Azure CLI sends the throughput as a string.
      const field = throughputSetting ? 'resource' : 'options';
      const { throughput } = body?.properties?.[field] ?? {};
      if (typeof throughput === 'string' && /^\d+$/.test(throughput)) {
        body = { ...body, properties: { ...body.properties, [field]: { ...body.properties[field], throughput: Number(throughput) } } };
      }
    }
    const validationBeforeParent = validationBeforeParentTypes.has(resourceType) && body.properties !== null
      ? capturedProviderValidation({ method: 'PUT', resourceType, body, providerRoute, referencesExistingServerFarm })
      : null;
    // Migration service checks its envelope before the parent and project fields afterwards.
    if (validationBeforeParent && (resourceType !== 'Microsoft.DataMigration/services/projects'
        || validationBeforeParent.body?.error?.code !== 'InvalidProjectProperties')) return validationBeforeParent;

    if (['Microsoft.Cdn/profiles/afdEndpoints', 'Microsoft.Cdn/profiles/endpoints',
      'Microsoft.Network/privateDnsZones/virtualNetworkLinks'].includes(resourceType)) {
      const parentIndependentValidation = capturedProviderValidation({ method: 'PUT', resourceType, body, providerRoute, referencesExistingServerFarm });
      if (['LocationRequired', 'InvalidResourceLocation', 'InvalidResourceName', 'InvalidRequestContent'].includes(parentIndependentValidation?.body?.error?.code)) {
        return parentIndependentValidation;
      }
    }

    if (resourceType === 'Microsoft.DBforPostgreSQL/flexibleServers/databases') {
      const name = providerRoute.typePath.split('/').at(-1);
      if (!/^[A-Za-z_][A-Za-z0-9_$-]{0,62}$/.test(name)) {
        return { status: 400, body: { error: { code: 'InvalidParameterValue', message: 'Invalid value given for parameter databaseName. Specify a valid parameter value.' } } };
      }
    }
    if (resourceType === 'Microsoft.ServiceBus/namespaces/queues') {
      const [, name] = providerRoute.typePath.split('/');
      const state = store.resourceProvisioningState({ ...providerRoute, typePath: `namespaces/${name}` });
      if (state === 'Creating') return { status: 429, body: { error: { code: 'NamespaceInTransition',
        message: `The namespace ${name} in subscription ${providerRoute.subscriptionId} is in transitioning state, its current state is ${state}.` } } };
    }
    const parent = nearestCapabilityParentRoute(providerRoute);
    const putMissingParent = capturedPutMissingParent(resourceType, parent);
    // Reading a parent can advance provisioning or build all its subnets.
    const existenceOnly = [
      'Microsoft.Network/virtualNetworks/subnets',
      'Microsoft.ApiManagement/service/apiVersionSets',
      'Microsoft.App/managedEnvironments/storages',
      'Microsoft.App/managedEnvironments/daprComponents',
      'Microsoft.ContainerRegistry/registries/scopeMaps',
      'Microsoft.ContainerService/managedClusters/maintenanceConfigurations',
      'Microsoft.OperationalInsights/workspaces/savedSearches',
      monitorLinkType,
    ].includes(resourceType);
    const requiredParent = !putMissingParent || !parent ? null
      : resourceType === tableType ? store.resources.get(operationId({ kind: 'resource', providerRoute: parent }).toLowerCase())
      : existenceOnly ? store.hasResource(parent) : store.getResource(parent);
    if (putMissingParent && !requiredParent) return putMissingParent;
    const enablesTables = capabilities => Array.isArray(capabilities)
      && capabilities.some(item => typeof item?.name === 'string' && item.name.toLowerCase() === 'enabletable');
    const throughputParent = throughputSetting && store.resources.get(resourceId.toLowerCase().split('/').slice(0, -2).join('/'));
    if (throughputSetting && !throughputParent) return envelopedError(404, 'ResourceNotFound', 'The parent resource was not found.');
    if ((throughputSetting || supportsThroughput) && body === null) return envelopedError(400, 'BadRequest', "Missing 'properties'");
    const tableAccount = resourceType === tableType ? requiredParent
      : throughputParent?.type === tableType && store.resources.get(resourceId.toLowerCase().split('/').slice(0, 9).join('/'));
    if (tableAccount && !enablesTables(tableAccount.properties.capabilities)) {
      const message = 'Local Cosmos DB tables require an account with EnableTable.';
      return envelopedError(501, 'GlobalStackResourceTypeNotEmulated', message, [{ code: 'ExplicitGap', message }]);
    }
    const sent = throughputSetting && body?.properties?.resource;
    if (sent?.autoscaleSettings && sent.throughput != null) {
      // A setting that was read back carries the throughput derived from autoscale.
      if (!Number.isInteger(sent.throughput)
        || sent.throughput !== cosmosThroughputResponse({ store, method: 'GET', pathname: resourceId })?.body?.properties?.resource?.throughput) {
        return envelopedError(400, 'BadRequest', 'Specify either throughput or autoscaleSettings.');
      }
      body = { ...body, properties: { ...body.properties, resource: { autoscaleSettings: sent.autoscaleSettings } } };
    }
    if (resourceType === 'Microsoft.Sql/servers/virtualNetworkRules') {
      if (!validVirtualNetworkRule(body)) return envelopedError(400, 'BadRequest', 'Invalid virtual network rule properties.');
      const { virtualNetworkSubnetId: id, ignoreMissingVnetServiceEndpoint: ignore = false } = body.properties;
      const subnet = store.resources.get(id.toLowerCase());
      if (subnet?.type !== 'Microsoft.Network/virtualNetworks/subnets') {
        return envelopedError(400, 'BadRequest', 'The specified subnet does not exist.');
      }
      const { serviceEndpoints: endpoints } = subnet.properties;
      if (!ignore && !(Array.isArray(endpoints) && endpoints.some(each => typeof each?.service === 'string' && each.service.toLowerCase() === 'microsoft.sql'))) {
        return envelopedError(400, 'VirtualNetworkRuleBadRequest', 'The subnet requires a Microsoft.Sql service endpoint.');
      }
      body = { properties: { virtualNetworkSubnetId: id, ignoreMissingVnetServiceEndpoint: ignore, state: 'Ready' } };
    }
    if (sqlAudit[resourceType] && !validAudit(resourceType, providerRoute.typePath.split('/').at(-1), body)) {
      return envelopedError(400, 'BadRequest', 'Invalid SQL audit setting name or properties.');
    }
    if (resourceType === 'Microsoft.Sql/servers/sqlVulnerabilityAssessments') {
      if (!/\/sqlVulnerabilityAssessments\/default$/i.test(providerRoute.typePath)) {
        return { status: 404, body: { error: { code: 'ResourceNotFound', message: 'Only the default assessment exists.' } } };
      }
      if (!['Enabled', 'Disabled'].includes(body?.properties?.state)) {
        return { status: 400, body: { error: { code: 'BadRequest', message: 'state must be Enabled or Disabled.' } } };
      }
    }
    if (resourceType === 'Microsoft.Sql/servers/connectionPolicies') {
      if (!/\/connectionPolicies\/default$/i.test(providerRoute.typePath)) {
        return { status: 404, body: { error: { code: 'ResourceNotFound', message: 'Only the default connection policy exists.' } } };
      }
      const connectionType = body?.properties?.connectionType;
      if (!['Default', 'Proxy', 'Redirect'].includes(connectionType)) {
        return { status: 400, body: { error: { code: 'BadRequest', message: 'connectionType must be Default, Proxy or Redirect.' } } };
      }
    }
    const fields = body?.properties ?? {};
    const hasText = key => typeof fields[key] === 'string' && fields[key].trim();
    let homeReplica, unusedReplica;
    if (registryChild) {
      const registry = requiredParent, location = regionName(body.location), home = regionName(registry.location);
      const existing = store.resources.get(resourceId.toLowerCase());
      if (existing && regionName(existing.location) !== location) {
        return envelopedError(409, 'InvalidResourceLocation', `The resource already exists in location '${existing.location}'.`);
      }
      const others = registryChildren(registry, replicationType).filter(({ id }) => id.toLowerCase() !== resourceId.toLowerCase());
      const taken = others.some(replica => regionName(replica.location) === location);
      if (resourceType === webhookType) {
        if (!existing && location !== home && !taken) {
          return registryError('RegistryResourceNotFoundInSpecifiedRegion', 'Create a webhook in the registry home region or one of the replication regions.', 404);
        }
        if (!existing && registryChildren(registry, webhookType).length >= webhookLimits[registry.sku?.name]) {
          return registryError('QuotaExceeded', `Quota exceeded for resource type webhooks for the registry SKU ${registry.sku.name}.`);
        }
      } else {
        const name = resourceId.split('/').at(-1).toLowerCase();
        if (registry.sku?.name !== 'Premium') return registryError('ResourceTypeNotSupportedForRegistry', 'Replications require a Premium registry.');
        if (taken || location === home && !existing && !homeReplication) {
          return registryError('MultipleReplicationsPerRegionNotSupported', `Only one replication in region ${location.toUpperCase()} is supported.`);
        }
        const status = existing && !policyBase ? existing.properties.status : { displayStatus: 'Ready', timestamp: store.nowIso() };
        body = { ...body, properties: { ...fields, status } };
        // The first replication also shows the home region as one, unless its name is taken.
        if (!existing && location !== home && name !== home && !others.some(({ id }) => id.toLowerCase().endsWith(`/${home}`))) {
          homeReplica = { providerRoute: { ...parent, typePath: `${parent.typePath}/replications/${home}` }, apiVersion, caller, homeReplication: true,
            body: { location: registry.location, properties: { zoneRedundancy: registry.properties.zoneRedundancy === 'Enabled' ? 'Enabled' : 'Disabled' } } };
        }
      }
    }
    if (resourceType === 'Microsoft.ContainerRegistry/registries/scopeMaps') {
      const repository = /^repositories\/(?:[^/\s]+\/)+(content|metadata)\/(read|write|delete)$/;
      const gateway = /^gateway\/[^/\s]+\/(config|message)\/(read|write)$/;
      if (!/^[a-zA-Z0-9_-]{5,50}$/.test(providerRoute.typePath.split('/').at(-1))) {
        return envelopedError(400, 'BadRequest', 'Use 5 to 50 letters, digits, hyphens or underscores for the scope map name.');
      }
      if (!Array.isArray(fields.actions) || !fields.actions.length || !fields.actions.every(action =>
        typeof action === 'string' && (repository.test(action) || gateway.test(action)))) {
        return envelopedError(400, 'BadRequest', 'A scope map requires one or more valid repository or gateway actions.');
      }
    }
    if (resourceType === 'Microsoft.Devices/IotHubs' && fields.authorizationPolicies != null) {
      const policies = fields.authorizationPolicies;
      if (!Array.isArray(policies) || policies.some(p => typeof p?.keyName !== 'string' || !p.keyName.trim()
        || typeof p.rights !== 'string' || !p.rights.trim()
        || [p.primaryKey, p.secondaryKey].some(k => k != null && (typeof k !== 'string' || !k.trim())))
        || new Set(policies.map(p => p.keyName)).size !== policies.length) {
        return { status: 400, body: { error: { code: 'BadRequest', message: 'Invalid authorizationPolicies.' } } };
      }
    }
    if (resourceType === 'Microsoft.ApiManagement/service/apiVersionSets'
      && (!hasText('displayName') || !['Segment', 'Query', 'Header'].includes(fields.versioningScheme))) {
      return { status: 400, body: { error: { code: 'ValidationError', message: 'A version set requires displayName and a versioningScheme of Segment, Query or Header.' } } };
    }
    if (resourceType === 'Microsoft.App/managedEnvironments/storages') {
      const file = fields.azureFile;
      if (!['ReadOnly', 'ReadWrite'].includes(file?.accessMode)
        || ![file.accountName, file.accountKey, file.shareName].every(value => typeof value === 'string' && value.trim())) {
        return envelopedError(400, 'ValidationError', 'Specify accountName, accountKey, shareName and a ReadOnly or ReadWrite accessMode.');
      }
      body = withoutStorageAndClusterSecrets(body, resourceType);
    }
    if (resourceType === 'Microsoft.App/managedEnvironments/daprComponents') {
      if (!hasText('componentType') || !hasText('version')) {
        return { status: 400, body: { error: { code: 'ValidationError', message: 'A component requires componentType and version.' } } };
      }
      body = componentSecretNames(body);
    }
    if (resourceType === 'Microsoft.ContainerService/managedClusters/maintenanceConfigurations'
      && fields.maintenanceWindow == null && fields.timeInWeek == null) {
      return { status: 400, body: { error: { code: 'ValidationError', message: 'A maintenance configuration requires maintenanceWindow or timeInWeek.' } } };
    }
    if (resourceType === 'Microsoft.OperationalInsights/workspaces/savedSearches'
      && !['category', 'displayName', 'query'].every(hasText)) {
      return { status: 400, body: { error: { code: 'ValidationError', message: 'A saved search requires category, displayName and query.' } } };
    }
    if (resourceType === 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials') {
      const { issuer, subject, audiences } = body.properties ?? {};
      if (typeof issuer !== 'string' || !/^https:\/\/[^/]/.test(issuer.toLowerCase()) || /[\\\s\p{Cc}]/u.test(issuer)
        || typeof subject !== 'string' || !subject.trim()
        || !Array.isArray(audiences) || !audiences.length || !audiences.every(value => typeof value === 'string')) {
        return envelopedError(400, 'InvalidParameterValue', 'Expected an HTTPS issuer, a subject and one or more audience strings.');
      }
      const prefix = requiredParent.id.toLowerCase() + '/';
      if (store.resources.ofType(resourceType).some(item => item.id.toLowerCase().startsWith(prefix) && item.id.toLowerCase() !== resourceId.toLowerCase()
        && item.properties.issuer === issuer && item.properties.subject === subject)) {
        return envelopedError(409, 'Conflict', 'This identity already has a credential with that issuer and subject.');
      }
    }
    if (resourceType === 'Microsoft.Sql/servers/elasticPools') {
      const { sku } = body;
      const settings = body.properties?.perDatabaseSettings;
      if ([body, sku, body.properties, settings].some(value =>
        value !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value)))) {
        return envelopedError(400, 'InvalidElasticPool', 'A pool and its sku, properties and perDatabaseSettings must be objects.');
      }
      if ([sku?.name, sku?.tier].some(value => value !== undefined && typeof value !== 'string')) {
        return envelopedError(400, 'InvalidElasticPool', 'Pool SKU name and tier must be strings.');
      }
      if ([sku?.capacity, settings?.minCapacity, settings?.maxCapacity].some(value => value !== undefined && !Number.isFinite(value))) {
        return envelopedError(400, 'InvalidCapacity', 'Elastic pool capacities must be numbers.');
      }
    }
    if (resourceType === 'Microsoft.Sql/servers/databases') {
      const existing = store.getResource(providerRoute);
      if (body.properties?.elasticPoolId === '') body = { ...body, properties: { ...body.properties, elasticPoolId: null } };
      const { elasticPoolId: id = existing?.properties.elasticPoolId } = body.properties ?? {};
      if (id != null || (body.sku ?? existing?.sku)?.name === 'ElasticPool') {
        const pool = typeof id === 'string' && store.resources.get(id.toLowerCase());
        if (pool?.type !== 'Microsoft.Sql/servers/elasticPools' || !pool.id.toLowerCase().startsWith(requiredParent.id.toLowerCase() + '/')) {
          return envelopedError(400, 'InvalidElasticPoolId', 'Specify an existing elastic pool on this server.');
        }
      }
    }

    if (requiredParent && (resourceType === 'Microsoft.ServiceBus/namespaces/queues' || resourceType === 'Microsoft.ServiceBus/namespaces/topics')) {
      const sku = requiredParent.sku;
      if (String(sku?.name ?? sku?.tier).toLowerCase() === 'basic') {
        const error = validateBasicMessaging(resourceType, body.properties);
        if (error) return error;
      }
    }

    if (resourceType === immutabilityPolicy) {
      const current = store.resources.get(resourceId.toLowerCase());
      if (policyMismatch(current, ifMatch)) return envelopedError(412, 'ConditionNotMet', 'Policy etag mismatch.');
      if (policyAction && !current) return envelopedError(404, 'ResourceNotFound', 'Policy not found.');
      const previous = current?.properties;
      const locked = previous?.state === 'Locked';
      const days = policyAction === 'lock' ? previous.immutabilityPeriodSinceCreationInDays : body?.properties?.immutabilityPeriodSinceCreationInDays;
      const { allowProtectedAppendWrites, allowProtectedAppendWritesAll } = policyAction ? previous : body?.properties ?? {};
      if (!providerRoute.typePath.endsWith('/default') || !Number.isInteger(days)
        || [allowProtectedAppendWrites, allowProtectedAppendWritesAll].some(value => value !== undefined && typeof value !== 'boolean')
        || (policyAction && (days < 1 || days > 146000))) {
        return envelopedError(400, 'InvalidRequestPropertyValue', 'Invalid immutability policy name, period or append settings.');
      }
      if (days < 1) return envelopedError(409, 'ContainerImmutabilityPolicyFailure', 'Operation not allowed on immutability policy with incorrect duration in days.');
      if (days > 146000) return envelopedError(409, 'ContainerImmutabilityPolicyFailure', 'Operation allowed on immutability policy with max duration in days 146000.');
      if (allowProtectedAppendWrites && allowProtectedAppendWritesAll) {
        return envelopedError(409, 'ContainerImmutabilityPolicyFailure',
          'Container immutability policy properties "allowProtectedAppendWrites" and "allowProtectedAppendWritesAll" are mutually exclusive.');
      }
      const changeAppend = locked && ['allowProtectedAppendWrites', 'allowProtectedAppendWritesAll']
        .some(key => body.properties?.[key] !== undefined && body.properties[key] !== (previous[key] ?? false));
      if (locked !== (policyAction === 'extend') || changeAppend || (locked && days <= previous.immutabilityPeriodSinceCreationInDays)) {
        return envelopedError(409, 'InvalidOperation', 'A locked policy can only be extended to a longer period.');
      }
      // These records carry no tags.
      body = { properties: { immutabilityPeriodSinceCreationInDays: days, allowProtectedAppendWrites, allowProtectedAppendWritesAll,
        state: policyAction ? 'Locked' : 'Unlocked' } };
    }
    const storageParent = storageAccountParentRoute(providerRoute);
    const storageParentState = storageParent ? store.resourceProvisioningState(storageParent) : null;
    if (storageParent && resourceType !== 'Microsoft.Storage/storageAccounts' && storageParentState && storageParentState !== 'Succeeded') {
      return storageAccountNotProvisioned();
    }
    if (resourceType === 'Microsoft.Storage/storageAccounts/blobServices/containers' && ['Blob', 'Container'].includes(body.properties?.publicAccess)
      && store.getResource(storageParent)?.properties?.allowBlobPublicAccess === false) {
      return envelopedError(409, 'PublicAccessNotPermitted', `Public access is not permitted on this storage account.\nRequestId:${randomUUID()}\nTime:${new Date().toISOString()}`);
    }

    if (resourceType === 'Microsoft.App/managedEnvironments') {
      if (body.properties === null) {
        const name = providerRoute.typePath.split('/').at(-1);
        return { status: 400, body: { error: { code: 'ManagedEnvironmentInvalidRequest',
          message: `Invalid request body for environment '${name}'. Must contain 'properties'.` } } };
      }
      const error = validateContainerEnvironment(body);
      if (error) return { status: 400, body: { error } };
    }

    if (resourceType === 'Microsoft.App/containerApps' && (fields.managedEnvironmentId || fields.environmentId)) {
      const environmentId = fields.managedEnvironmentId || fields.environmentId;
      if ([fields.managedEnvironmentId, fields.environmentId].some(id => id != null && typeof id !== 'string')) {
        return envelopedError(404, 'ManagedEnvironmentNotFound', 'Specify one existing environment.');
      }
      const key = environmentId.toLowerCase();
      if (store.resources.get(key)?.type !== 'Microsoft.App/managedEnvironments'
        || (fields.environmentId && fields.environmentId.toLowerCase() !== key)) {
        return envelopedError(404, 'ManagedEnvironmentNotFound', fields.environmentId && fields.managedEnvironmentId
          ? 'Specify one existing environment.' : `Environment ${environmentId} was not found.`);
      }
      // A template can write the storage after the app.
      const volumes = direct && Array.isArray(fields.template?.volumes) ? fields.template.volumes : [];
      for (const volume of volumes) {
        if (volume?.storageType === 'AzureFile' && (typeof volume.storageName !== 'string' || !volume.storageName.trim()
          || !store.resources.has(`${environmentId}/storages/${volume.storageName}`.toLowerCase()))) {
          return envelopedError(400, 'StorageNotFound', 'The environment does not contain the specified storage.');
        }
      }
      body = { ...body, properties: { ...fields, environmentId, managedEnvironmentId: environmentId } };
    }

    if (resourceType === 'Microsoft.EventGrid/systemTopics/eventSubscriptions') {
      const eventValidation = validateStorageSystemSubscription(store, providerRoute, body, functionsRouter);
      if (eventValidation) return eventValidation;
    }
    // A subscription may expose no server versions in a region. A region
    // requiring an explicit disk size can also fail after accepting the PUT.
    const postgres = resourceType === 'Microsoft.DBforPostgreSQL/flexibleServers'
      ? postgresRegions?.[String(body.location).toLowerCase()] : null;
    const missingStorage = postgres?.requiresStorageSize && !store.resources.has(resourceId.toLowerCase())
      && !body.properties?.storage?.storageSizeGB;
    if (resourceType.toLowerCase() === 'microsoft.insights/actiongroups' && apiVersion === '2023-01-01') {
      // Monitor converts JSON numbers and booleans to text before enforcing the length limit.
      const name = body.properties?.groupShortName;
      if (typeof name === 'boolean' || Number.isFinite(name)) {
        body = { ...body, properties: { ...body.properties, groupShortName: String(name) } };
      }
    }
    if (resourceType.toLowerCase() === 'microsoft.eventhub/namespaces/eventhubs' && parent) {
      const sku = store.getResource(parent)?.sku;
      if (String(sku?.tier ?? sku?.name).toLowerCase() === 'standard') {
        const write = standardEventHubWrite(body, store.getResource(providerRoute)?.properties);
        if (write.status) return write;
        body = write.body;
      }
    }
    if (['Microsoft.Network/privateDnsZones/SOA', 'Microsoft.Network/dnsZones/SOA'].includes(resourceType)
      && providerRoute.typePath.endsWith('/@')) {
      const stored = store.getResource(providerRoute) ?? publicDnsRead(store, providerRoute)?.body;
      const prior = stored?.properties?.SOARecord ?? stored?.properties?.soaRecord;
      const record = body.properties?.SOARecord ?? body.properties?.soaRecord;
      if (prior && record && typeof record === 'object' && !Array.isArray(record)) {
        if (record.host === undefined) record.host = prior.host;
        if (record.serialNumber === undefined) record.serialNumber = prior.serialNumber;
      }
    }
    // Azure gives a vault that these API versions create the role model. A stored or recovered vault keeps its own.
    if (resourceType === 'Microsoft.KeyVault/vaults' && apiVersion >= '2026-02-01' && !recovery && !store.resources.has(resourceId.toLowerCase())
      && plain(body.properties) && body.properties.enableRbacAuthorization == null) body = { ...body, properties: { ...body.properties, enableRbacAuthorization: true } };
    if (resourceType === 'Microsoft.KeyVault/vaults' && ![undefined, true].includes(body.properties?.enablePurgeProtection)
      && store.resources.get(resourceId.toLowerCase())?.properties.enablePurgeProtection === true) {
      return envelopedError(400, 'BadRequest', 'Enabling the purge protection for a vault is an irreversible action.');
    }
    if (direct && resourceType === 'Microsoft.KeyVault/vaults/secrets' && validateKeyVaultName(resourceType, providerRoute)) return { status: 404 };
    const validation = capturedProviderValidation({ store, stored: store.resources.get(resourceId.toLowerCase()), method: 'PUT', resourceType, body, providerRoute, apiVersion,
      siblings: resourceType === 'Microsoft.Network/virtualNetworks/subnets'
        ? store.listResourcesByType({ ...providerRoute, typePath: providerRoute.typePath.split('/').slice(0, -1).join('/') })
          .filter(child => child.id.toLowerCase() !== resourceId.toLowerCase())
        : undefined,
      parentSpaces: resourceType === 'Microsoft.Network/virtualNetworks/subnets'
        ? store.resources.get(resourceId.toLowerCase().split('/subnets/')[0])?.properties?.addressSpace?.addressPrefixes
        : undefined,
      referencesExistingServerFarm, serverFarm, postgres, missingStorage });
    if (validation) return validation;
    if (policyBase && resourceType === 'Microsoft.Storage/storageAccounts/fileServices/shares'
      && body.properties?.enabledProtocols != null && body.properties.enabledProtocols !== policyBase.properties.enabledProtocols) {
      return envelopedError(400, 'InvalidHeaderValue', 'The share protocol cannot be changed.');
    }
    if (vaultObject) {
      const [, vaultName, , name] = providerRoute.typePath.toLowerCase().split('/');
      const vault = keyVaultRouter?.vaults.get(vaultName);
      if (vault?.certificates.has(name) || vault?.deletedCertificates.has(name)) {
        return envelopedError(409, 'Conflict', 'Manage the linked key or secret through its certificate.');
      }
    }
    if (throughputSetting) {
      const { throughput: old, autoscaleSettings: oldScale, ...options } = throughputParent.properties.options ?? {};
      const { throughput, autoscaleSettings } = body.properties.resource;
      if (throughputParent.type !== tableType) {
        if (ownThroughput(store, throughputParent) === null) return envelopedError(400, 'BadRequest', 'Dedicated throughput was not configured at creation.');
        if ((oldScale?.maxThroughput == null) !== (autoscaleSettings?.maxThroughput == null)) return envelopedError(400, 'BadRequest', 'Changing throughput mode requires migration.');
      }
      store.change(throughputParent, { properties: { ...throughputParent.properties, options: { ...options, ...(autoscaleSettings?.maxThroughput == null ? { throughput, ...(oldScale && throughputParent.type !== tableType ? { autoscaleSettings: oldScale } : {}) }
        : { autoscaleSettings: throughputParent.type === tableType ? autoscaleSettings : { ...oldScale, maxThroughput: autoscaleSettings.maxThroughput } }) } } });
      const result = cosmosThroughputResponse({ store, method: 'GET', pathname: resourceId });
      policyAfterWrite({ ...result.body, name: `${throughputParent.name}/default` });
      return result;
    }
    if (serverFarm && isWebAppKind(body.kind) && body.properties.reserved === undefined) {
      body = { ...body, properties: { ...body.properties, reserved: planIsLinux(serverFarm) } };
    }
    if (resourceType === 'Microsoft.ContainerRegistry/registries') {
      const registry = store.getResource(providerRoute);
      if (registry) {
        const replicas = registryChildren(registry, replicationType), home = regionName(registry.location);
        if (replicas.length && regionName(body.location) !== home) {
          return registryError('Conflict', 'Cannot change the registry location while replications exist.', 409);
        }
        if (registryChildren(registry, webhookType).length > webhookLimits[body.sku.name]) {
          return registryError('Conflict', 'The registry has too many webhooks for the requested SKU.', 409);
        }
        if (body.sku.name !== 'Premium' && replicas.length) {
          if (replicas.some(({ location }) => regionName(location) !== home)) {
            return registryError('Conflict', 'Cannot update the registry SKU due to reason: Registry has active replications in other regions. Please remove them before proceeding.', 409);
          }
          const locked = lockedOperation(store, 'DELETE', replicas[0].id);
          if (locked) return locked;
          unusedReplica = providerRouteFromResourceId(replicas[0].id);
        }
      }
      const stored = registry?.properties;
      const previous = stored?.policies;
      const rules = stored?.networkRuleSet;
      if (body.sku.name !== 'Premium' && stored?.dataEndpointEnabled && body.properties?.dataEndpointEnabled === undefined) {
        return envelopedError(400, 'InvalidRequestBody', 'Disable data endpoints before leaving Premium.');
      }
      if (body.sku.name === 'Basic' && stored?.anonymousPullEnabled && body.properties?.anonymousPullEnabled === undefined) {
        return envelopedError(400, 'InvalidRequestBody', 'Disable anonymous pull before moving to Basic.');
      }
      if (body.sku.name !== 'Premium' && (rules?.defaultAction === 'Deny' || rules?.ipRules?.length)) {
        return envelopedError(400, 'InvalidRequestBody', 'Reset network rules before leaving Premium.');
      }
      if (policyBase) body = { ...body, properties: { ...body.properties } };
      if (policyBase && body.properties.networkRuleSet) {
        body.properties.networkRuleSet = { ...rules, ...body.properties.networkRuleSet };
      }
      const policies = body.properties?.policies === undefined ? previous : body.properties.policies;
      const retention = policies?.retentionPolicy;
      if (retention !== undefined && !emptyObject(retention)
        && (body.sku.name !== 'Premium' || !Number.isInteger(retention?.days)
        || retention.days < 0 || retention.days > 365 || !['enabled', 'disabled'].includes(retention.status)
        || (retention.type !== undefined && retention.type !== 'UntaggedManifests')
        || Object.keys(retention).some(key => !['days', 'status', 'type'].includes(key)))) {
        return { status: 400, body: { error: { code: 'InvalidRequestBody',
          message: 'Retention requires Premium, 0 to 365 whole days, enabled or disabled status and optional type UntaggedManifests.' } } };
      }
      if (policyBase && body.properties?.policies) body.properties.policies = { ...previous, ...policies };
    }
    if (resourceType === 'Microsoft.Network/loadBalancers') {
      const error = networkSecurityPlane.validatePools(store.getResource(providerRoute), body);
      if (error) return error;
    }
    // Name availability is advisory. Recheck on the shared direct and template write path.
    if (resourceType === 'Microsoft.Storage/storageAccounts' || resourceType === 'Microsoft.KeyVault/vaults') {
      const name = providerRoute.typePath.split('/')[1];
      for (const existing of store.resources.values()) {
        if (existing.type.toLowerCase() !== resourceType.toLowerCase() || existing.name.toLowerCase() !== name.toLowerCase()
          || existing.id.toLowerCase() === resourceId.toLowerCase()) continue;
        if (resourceType === 'Microsoft.KeyVault/vaults') {
          return { status: 409, body: { error: { code: 'VaultAlreadyExists', message: vaultNameTakenMessage(name) } } };
        }
        const sameSubscription = existing.id.toLowerCase().startsWith('/subscriptions/' + providerRoute.subscriptionId.toLowerCase() + '/');
        return { status: 409, body: { error: sameSubscription
          ? { code: 'StorageAccountAlreadyExists', message: `The storage account named ${name} already exists under the subscription.` }
          : { code: 'StorageAccountAlreadyTaken', message: `The storage account named ${name} is already taken.` } } };
      }
    }
    if (resourceType === 'Microsoft.CognitiveServices/accounts' && body.properties?.customSubDomainName) {
      const nameOf = account => String(account?.properties?.customSubDomainName ?? '').toLowerCase();
      const wanted = nameOf(body);
      if (wanted !== nameOf(store.getResource(providerRoute)) && store.resources.ofType(resourceType).some(account => nameOf(account) === wanted)) {
        return envelopedError(409, 'Conflict', `The custom subdomain name '${body.properties.customSubDomainName}' is already used by another account.`);
      }
    }
    const conflict = storageParent && store.storageDeletionConflict(resourceId, resourceType);
    if (conflict) return { status: 409, body: { error: { code: conflict, message: 'Deletion is still in progress. Retry after deletion completes.' } } };
    if (resourceType === 'Microsoft.Authorization/roleDefinitions') return putRoleDefinition(caller, resourceId, body);
    if (resourceType === 'Microsoft.EventGrid/systemTopics') {
      const topicValidation = validateSystemTopic(store, `/subscriptions/${providerRoute.subscriptionId}/resourceGroups/${providerRoute.resourceGroupName}/providers/Microsoft.EventGrid/${providerRoute.typePath}`, body);
      if (topicValidation) return topicValidation;
    }
    let databricksManagedGroup = null;
    if (resourceType.startsWith('Microsoft.Databricks/')) {
      const prepared = prepareDatabricksPut({ resourceType, body, providerRoute, existing: store.getResource(providerRoute), store, apiVersion });
      if (prepared.status) return prepared;
      body = prepared.body;
      databricksManagedGroup = prepared.managedResourceGroup;
    }
    if (redisCreationRetired && resourceType === 'Microsoft.Cache/redis' && !store.resources.has(resourceId.toLowerCase())) {
      return { status: 400, body: { error: { code: 'BadRequest',
        message: `Azure Cache for Redis is retiring, create Azure Managed Redis instance instead. Learn more: https://aka.ms/AzureCacheForRedisRetirement \r\nRequestID=${randomUUID()}` } } };
    }
    const account = resourceType === 'Microsoft.Storage/storageAccounts' && store.resources.get(resourceId.toLowerCase());
    const storageSku = resourceType === 'Microsoft.Storage/storageAccounts' && (body.sku ?? body.properties?.sku ?? account?.sku);
    if (account?.sku?.name && account.sku.name !== storageSku.name && !canChangeStorageSku(account, storageSku.name, body.kind)) {
      return envelopedError(501, 'GlobalStackRouteNotImplemented', 'This storage account SKU change is not implemented.',
        [{ code: 'ExplicitGap', message: 'Unsupported local storage account PUT request.' }]);
    }
    if (typeof storageSku?.name === 'string') {
      if (account) body = { kind: account.kind, ...body };
      body = { ...body, sku: withTier(storageSku) };
      if (body.properties?.sku) {
        const { sku: _sku, ...properties } = body.properties;
        body = { ...body, properties };
      }
    }
    const egressError = validateEgressMutation(store, resourceType, providerRoute, body);
    if (egressError) return egressError;
    // Observed on Azure for a new CNAME only, not for another record beside an existing CNAME.
    if (resourceType === 'Microsoft.Network/privateDnsZones/CNAME') {
      const name = providerRoute.typePath.split('/').at(-1);
      if (privateRecordTypes.some(type => type !== 'CNAME' && store.resources.has(`${requiredParent.id}/${type}/${name}`.toLowerCase()))) {
        return { status: 409, body: { code: 'Conflict', message: 'The CNAME record could not be created because another record with the same name already exists in this zone.' } };
      }
    }
    if (resourceType === linkType) {
      const linked = store.resources.get(resourceId.toLowerCase())?.properties?.virtualNetwork?.id;
      const changesNetwork = linked && linked.toLowerCase() !== body.properties.virtualNetwork.id.toLowerCase();
      // Not captured from Azure. Accepting the write would lose it when the deletion ends.
      if ((direct || !changesNetwork) && store.isDeleting(resourceId.toLowerCase())) {
        return { status: 409, body: { error: { code: 'Conflict', message: `The resource '${resourceId}' is being deleted. Wait for the deletion to end and send the request again.` } } };
      }
      if (changesNetwork) {
        const error = { code: 'BadRequest', message: 'Virtual network associated with the link cannot be changed.' };
        if (!direct) {
          return { status: 409, body: { error }, deploymentError: { code: 'ResourceDeploymentFailure', target: resourceId,
            message: "The resource write operation failed to complete successfully, because it reached terminal provisioning state 'Failed'." } };
        }
        if (!store.records) checkTags(resourceType, body.tags);
        else {
          // The limits of an ordinary write hold too, so make that write and always take it back. The store takes back only what it refused.
          const undo = new StoreRefusal(409, error.code, error.message);
          let failure = null;
          try {
            store.atomic(() => {
              try { store.putResource({ ...providerRoute, apiVersion, body, capability, recoverFailedProvisioning: true }); } catch (thrown) { failure = thrown; }
              throw undo;
            });
          } catch (thrown) { if (thrown !== undo) throw thrown; }
          if (failure) throw failure;
        }
        return { status: 202, body: {}, asyncOperation: true, operationError: error };
      }
    }
    if (resourceType === 'Microsoft.Network/privateEndpoints') {
      const known = `/subscriptions/${providerRoute.subscriptionId}/`.toLowerCase();
      const states = withConnectionStates(store.getResource(providerRoute), body, (id, action) => {
        // The owner of this subscription can approve what is in it, and nothing says who approves for an alias.
        if (!armAuthorizer || !caller || caller.owner || !id.startsWith('/')) return id.toLowerCase().startsWith(known) ? 'allowed' : 'unknown';
        return armAuthorizer.allowed(caller, id, action) ? 'allowed' : 'denied';
      });
      if (states.refusal) return { status: 403, body: { error: armAuthorizer.linkedDenial(caller, resourceId, `${resourceType}/write`, states.refusal) } };
      body = states.body;
    }

    const contract = direct && capturedCreates ? createContract(resourceType, apiVersion, body) : undefined;
    const smb = body.properties?.protocolSettings?.smb;
    if (resourceType === 'Microsoft.Storage/storageAccounts/fileServices' && smb) {
      for (const field of ['versions', 'authenticationMethods', 'kerberosTicketEncryption', 'channelEncryption']) {
        if (smb[field] === '') delete smb[field];
      }
    }
    const serviceSettings = storageServiceUpdate(resourceType, providerRoute, body.properties, store);
    if (newPlan) {
      const { id, body: plan } = newPlan;
      const target = { id, type: 'Microsoft.Web/serverfarms', name: id.split('/').at(-1), body: plan, apiVersion };
      const preview = policyGate({ ...target, dryRun: true });
      // The real evaluation records a denial.
      if (preview.error) return policyGate(target).error ?? preview.error;
      const changed = preview.changed ? policy.bodyFromView(plan, preview.view) : plan;
      if (planIsLinux(changed) !== planIsLinux(plan) || changed.sku?.name !== 'Y1' || changed.location !== plan.location) {
        return { status: 409, body: { error: { code: 'Conflict', message: 'A policy changes the Consumption plan so that the Function App cannot use it.' } } };
      }
      checkTags(resourceType, body.tags);
      const created = writeProviderResource({ providerRoute: newPlan.route, apiVersion, caller, body: plan });
      if (created.status >= 400) return created;
    }
    const primary = account?.properties?.primaryLocation ?? body.location ?? account?.location;
    const region = typeof primary === 'string' && typeof storageSku?.name === 'string' && /^Standard_(RA)?GZ?RS$/.test(storageSku.name)
      ? primary.replace(/\s/g, '').toLowerCase() : null;
    const priorGrant = resourceType === 'Microsoft.Authorization/roleAssignments' && store.resources.get(resourceId.toLowerCase());
    const stored = () => store.putResource({
      secondaryLocation: region ? regionCatalog().find(({ name }) => name === region)?.metadata.pairedRegion?.[0] : undefined,
      ...providerRoute,
      tableCorsWrite: Boolean(serviceSettings && Object.hasOwn(body.properties ?? {}, 'cors')),
      body: serviceSettings ? { ...body, properties: serviceSettings } : body,
      apiVersion,
      capability,
      createSequence: contract?.sequence,
      provisioningError: missingStorage ? {
        code: 'ResourceOperationFailure',
        message: "The resource operation completed with terminal provisioning state 'Failed'.",
        details: [{ code: 'UpsertServerManagementOperationUnsupportedStorageSize',
          message: 'Invalid Storage size [] MB. For allowed values, see documentation:  https://learn.microsoft.com/en-us/azure/postgresql/flexible-server/concepts-storage' }],
      } : null,
      recoverFailedProvisioning: true,
    });
    let result;
    try {
      if (recovery) {
        checkTags(resourceType, body.tags);
        storeOwnedResource(store.resources, resourceId.toLowerCase(), body);
        result = { resource: structuredClone(body), created: true };
      } else result = stored();
    } catch (error) {
      // An app that cannot be stored leaves no new plan behind.
      if (newPlan) store.deleteResource(newPlan.route);
      throw error;
    }
    if (resourceType === webhookType) {
      const key = resourceId.toLowerCase(), { serviceUri, customHeaders } = fields;
      store.registryWebhooks.set(key, { serviceUri, customHeaders });
      if (result.created) store.registryWebhookEvents.delete(key);
    }
    if (homeReplica) {
      const created = writeProviderResource(homeReplica);
      if (created.status >= 400) {
        store.deleteResource(providerRoute);
        return created;
      }
    }
    if (unusedReplica) store.deleteResource(unusedReplica);
    if (keepRevision) store.onceKept(keepRevision);
    if (resourceType === 'Microsoft.App/managedEnvironments/storages') {
      store.appSecrets.set(result.resource.id.toLowerCase(), [{ name: 'accountKey', value: fields.azureFile.accountKey }]);
    }
    if (resourceType === 'Microsoft.App/managedEnvironments/daprComponents' && Object.hasOwn(fields, 'secrets')) {
      const key = result.resource.id.toLowerCase();
      const previous = new Map(store.daprSecrets.get(key)?.map(({ name, value }) => [name, value]));
      const secrets = Array.isArray(fields.secrets) ? fields.secrets.map(secret => ({
        name: secret?.name, value: secret?.value ?? previous.get(secret?.name) ?? '',
      })) : [];
      if (secrets.length) store.daprSecrets.set(key, secrets);
      else store.daprSecrets.delete(key);
    }
    if (databricksManagedGroup) claimDatabricksManagedResourceGroup(store, databricksManagedGroup);
    // Asked only once the write has passed validation and is stored, so a rejected write uses up no fault.
    // The settings of a slot have no provisioning phase, as those of an app.
    // A recovered vault was provisioned before its deletion.
    const fault = deletedVault || resourceType === 'Microsoft.Web/sites/slots/config' ? null : provisioningFault?.({ resourceId, resourceType, created: result.created }) ?? null;
    const forcedAsync = Boolean(fault) && !result.asyncAccepted;
    if (fault) {
      result.resource = store.holdProvisioning(providerRoute, { state: fault.state ?? (result.created ? 'Creating' : 'Updating'),
        until: Date.now() + fault.durationMs, terminalStatus: fault.error ? 'Failed' : 'Succeeded', error: fault.error });
      result.asyncAccepted = true;
      if (fault.error) result.deferredProvisioningError = fault.error;
      if (priorGrant && effectiveAssignment(priorGrant)) {
        const current = store.resources.get(resourceId.toLowerCase()), lifecycle = current.globalstack.lifecycleState;
        for (const key of ['condition', 'conditionVersion', 'principalType']) {
          if (!fault.error) (lifecycle.nextGrantFields ??= {})[key] = current.properties[key] ?? null;
          current.properties[key] = priorGrant.properties[key] ?? null;
        }
        current.globalstack.retainedAssignment = true;
        store.touch(current);
        result.resource = structuredClone(current);
      }
    }
    if (deletedVault) {
      for (const child of recovery?.children ?? []) storeOwnedResource(store.resources, child.id.toLowerCase(), child);
      store.deletedVaults.delete(deletedVault.name.toLowerCase());
    }
    if (typeof onResourcePut === 'function' && !result.deferredProvisioningError) {
      onResourcePut({
        store,
        providerRoute,
        resourceType,
        ...(recovery?.vault && { recoveredVault: recovery.vault }),
        body: appSecretMetadata(resourceType, body),
        apiVersion,
        capability,
        resource: result.resource,
      });
    }
    if (!result.deferredProvisioningError) policyAfterWrite(store.linked()({ ...(store.resources.get(resourceId.toLowerCase()) ?? result.resource) }), resourceType);
    if (resourceType === 'Microsoft.DataMigration/services/projects/tasks' && migrationRunner) {
      const [, serviceName, , projectName, , taskName] = providerRoute.typePath.split('/');
      const task = migrationRunner.getTask({ serviceName, projectName, taskName });
      if (!task.error) {
        result.resource = task.body;
      }
    }
    if (direct && resourceType === linkType) {
      // A write during an injected delay ends as the one that is delayed.
      const key = resourceId.toLowerCase(), pending = store.heldProvisioning.has(key) ? store.resources.get(key).globalstack.lifecycleState : null;
      return { status: 202, body: {}, asyncOperation: true, completedCreate: !pending, deferredProvisioningError: pending?.error,
        until: pending?.heldUntil, retryAfterSeconds: fault?.retryAfterSeconds ?? 1 };
    }
    if (serverFirewallTypes.includes(resourceType)) {
      return {
        status: 202,
        body: { operation: 'UpsertServerFirewallRulesManagementOperation', startTime: new Date().toISOString() },
        asyncOperation: true,
      };
    }
    // An injected hold changes the lifecycle and retry delay, while retaining
    // the provider's initial response. A GET always reads the stored resource.
    if (contract && result.created && (fault || !result.deferredProvisioningError)) {
      return {
        status: contract.status,
        body: contract.body ? contract.body() : result.resource,
        asyncOperation: result.asyncAccepted,
        resourceLocation: contract.resourceLocation,
        ...(fault ? { retryAfterSeconds: fault.retryAfterSeconds, deferredProvisioningError: result.deferredProvisioningError } : {}),
      };
    }
    // The emulator returns 200 on creation for these types.
    const createdOkTypes = new Set([
      'microsoft.insights/privatelinkscopes/scopedresources',
      webhookType.toLowerCase(),
      'microsoft.sql/servers/sqlvulnerabilityassessments',
      'microsoft.sql/servers/connectionpolicies',
      'microsoft.apimanagement/service/apiversionsets',
      'microsoft.app/managedenvironments/storages',
      'microsoft.app/managedenvironments/daprcomponents',
      'microsoft.containerservice/managedclusters/maintenanceconfigurations',
      'microsoft.operationalinsights/workspaces/savedsearches',
      'microsoft.keyvault/vaults/secrets',
      'microsoft.storage/storageaccounts/blobservices/containers/immutabilitypolicies',
      'microsoft.storage/storageaccounts/managementpolicies',
      'microsoft.storage/storageaccounts/queueservices/queues',
      'microsoft.storage/storageaccounts/tableservices/tables',
      'microsoft.web/serverfarms',
      'microsoft.web/sites',
      'microsoft.web/sites/slots',
      'microsoft.web/sites/slots/config',
      'microsoft.web/sites/config',
      'microsoft.documentdb/databaseaccounts',
      'microsoft.servicebus/namespaces/queues',
      'microsoft.servicebus/namespaces/topics',
      'microsoft.servicebus/namespaces/topics/subscriptions',
      'microsoft.servicebus/namespaces/topics/subscriptions/rules',
      'microsoft.eventhub/namespaces/eventhubs',
      'microsoft.eventhub/namespaces/eventhubs/consumergroups',
      'microsoft.eventhub/namespaces/eventhubs/authorizationrules',
      'microsoft.eventhub/namespaces/authorizationrules',
      'microsoft.servicebus/namespaces/queues/authorizationrules',
      'microsoft.servicebus/namespaces/topics/authorizationrules',
      // These writes complete immediately.
      'microsoft.documentdb/databaseaccounts/tables',
      'microsoft.documentdb/databaseaccounts/sqldatabases',
      'microsoft.documentdb/databaseaccounts/sqldatabases/containers',
      'microsoft.documentdb/databaseaccounts/sqldatabases/containers/storedprocedures',
      'microsoft.documentdb/databaseaccounts/sqldatabases/containers/userdefinedfunctions',
      'microsoft.documentdb/databaseaccounts/sqldatabases/containers/triggers',
      // Not recorded. A client accepts only 200 here.
      'microsoft.managedidentity/userassignedidentities/federatedidentitycredentials',
      'microsoft.cache/redis/firewallrules',
      'microsoft.insights/components',
      'microsoft.insights/metricalerts',
    ]);
    const postgresCreate = result.created && postgresTypes.has(resourceType);
    // A client follows the operation of a new environment or app.
    const completedCreate = postgresCreate || (direct && result.created && ['Microsoft.App/managedEnvironments', 'Microsoft.App/containerApps'].includes(resourceType));
    const createdStatus = postgresCreate ? 202 : serviceSettings || sqlAudit[resourceType] || createdOkTypes.has(resourceType.toLowerCase()) ? 200 : 201;
    const asyncBodyTypes = new Set([
      ...(result.created ? ['Microsoft.Cache/redis', 'Microsoft.ContainerService/managedClusters'] : []),
      'Microsoft.ApiManagement/service',
      'Microsoft.Web/serverfarms',
      'Microsoft.Web/sites',
      'Microsoft.ServiceBus/namespaces',
      'Microsoft.DocumentDB/databaseAccounts',
    ]);
    // A type that answers at once keeps its status and body when a fault makes the write long-running.
    const status = result.asyncStatus
      ?? (result.asyncAccepted && !forcedAsync && !asyncBodyTypes.has(resourceType) ? 202 : result.created ? createdStatus : 200);
    const responseBody = result.asyncAccepted && !result.asyncResponseBody && !forcedAsync && !asyncBodyTypes.has(resourceType)
      ? undefined
      // A link is ready at once, but its write answers as the recorded one.
      : resourceType === monitorLinkType ? { ...result.resource, properties: { ...result.resource.properties, provisioningState: 'Provisioning' } }
      : serviceSettings && !result.asyncAccepted ? { ...result.resource, properties: body.properties ?? {} }
      : result.created && resourceType === 'Microsoft.Network/virtualNetworkGateways' ? without(result.resource, 'virtualNetworkGatewayMigrationStatus') : result.resource;
    return {
      status: resourceType === monitorScopeType && !policyBase ? 201 : status,
      body: responseBody,
      asyncOperation: completedCreate || result.asyncAccepted,
      completedCreate: completedCreate && !result.asyncAccepted,
      deferredProvisioningError: result.deferredProvisioningError,
      ...(fault ? { retryAfterSeconds: fault.retryAfterSeconds } : {}),
    };
  }

  // The value of a Key Vault parameter reference, or null unless the vault is deployed here and holds the secret.
  function secretReference(reference) {
    const route = typeof reference?.keyVault?.id === 'string' ? providerRouteFromResourceId(reference.keyVault.id) : null;
    const [collection, vaultName, ...rest] = route?.typePath.split('/') ?? [];
    if (!route || route.scopeId || route.providerNamespace.toLowerCase() !== 'microsoft.keyvault' || collection?.toLowerCase() !== 'vaults' || rest.length
      || typeof reference.secretName !== 'string' || !store.resources.has(withoutTrailing(reference.keyVault.id, '/').toLowerCase())) return null;
    const record = keyVaultRouter?.vaults.get(vaultName.toLowerCase())?.secrets.get(reference.secretName.toLowerCase());
    const selected = reference.secretVersion ? record?.versions?.get(String(reference.secretVersion)) : record;
    return selected && selected.attributes?.enabled !== false && typeof selected.value === 'string' ? selected.value : null;
  }

  // A deployment reads the locations and secrets here, and its validation reads the same ones.
  function templateSources(subscriptionId, guard, onSecret = () => {}) {
    return {
      resourceGroupLocations: Object.fromEntries(store.listResourceGroups(subscriptionId).map(group => [group.name.toLowerCase(), group.location])),
      secretReference: reference => {
        if (detached) throw Object.assign(new Error('Use inline parameters instead of Key Vault references for what-if.'), { code: 'GlobalStackWhatIfNotImplemented' });
        onSecret(); guard?.(reference?.keyVault?.id, 'deploy'); return secretReference(reference); },
    };
  }

  function profileDeploymentRefusal(operations) {
    if (!profile) return null;
    for (const operation of operations) {
      if ((operation.kind === 'deployment' || operation.end) && parseSubscriptionDeploymentRoute(operation.id)) {
        return profile.refusedWrite('Microsoft.Resources/deployments', null, false);
      }
    }
    return null;
  }

  function unsupportedRecovery(scope, properties) {
    const limit = recoveryLimit(scope, properties);
    const message = limit ? `Recovery is not supported for this deployment: ${limit}.`
      : 'Recovery requires a supported saved deployment in this resource group.';
    return envelopedError(501, 'GlobalStackDeploymentNotImplemented', message);
  }

  function validateTemplate(caller, scope, body, generated = new Map()) {
    const guard = templateGuard(caller);
    let roles = false;
    const checked = operation => operation.kind === 'deployment' || Boolean(operation.end) || isRole(operation.providerRoute);
    const validation = validateDeployment({ evaluationMode, generated, onExpanded: operations => {
      roles = operations.some(checked);
      return profileDeploymentRefusal(operations);
    }, deployer: caller?.deployer, guard, checkComputeAvailability, isOpenAiRestricted, ...scope, ...templateSources(scope.subscriptionId, guard), body,
      resourceExists: id => { const route = providerRouteFromResourceId(id); return Boolean(route && store.getResource(route)); }, storedResource: storedAsIs });
    const { validationLevel, ...properties } = body?.properties ?? {};
    if (validation.status !== 200 || !roles || validationLevel === 'Template') return validation;
    // Roles at the subscription and nested deployments get the checks that the deployment makes before the first write.
    // Complete mode cannot be deployed here but can be validated, and the template can read which mode was asked for.
    return applyDeployment({ ...scope, caller: validationLevel === 'ProviderNoRbac' && caller ? { ...caller, owner: true } : caller,
      body: { ...body, name: scope.deploymentName, properties: { ...properties, mode: 'Incremental' } }, deploymentMode: properties.mode, generated,
      inspect: (operations, beforeWrite) => beforeWrite(...operations.filter(checked)) ?? validation });
  }

  function sendDeployment(req, res, url, { status, body }) {
    if (status >= 400 || body?.properties?.provisioningState !== 'Failed') return sendJson(res, status, body);
    const version = encodeURIComponent(url.searchParams.get('api-version') ?? '');
    const path = body.id.split('/').map(encodeURIComponent).join('/');
    const poll = `${facadeOrigin(req)}${path}/operationStatuses/${randomUUID()}?api-version=${version}`;
    req.armErrorCode = body.properties.error?.code ?? 'DeploymentFailed';
    // The store returns a copy. Keep the failure in history for the poll.
    body.properties.provisioningState = 'Accepted';
    delete body.properties.error;
    return sendJson(res, status, body, { 'azure-asyncoperation': poll, 'retry-after': '0' });
  }

  // Room for the record of a failed deployment without its steps is set aside first, so that what it wrote has a record.
  function applyDeployment(request) {
    let release;
    try {
      // An inspection writes no record.
      if (!request.inspect) release = store.records?.reserve(8192);
      return withTemplateMeter(outermost => {
        const result = applyMeteredDeployment(request, outermost, release), limit = exceededTemplateLimit();
        if (detached && limit) throw limit;
        return result;
      }, evaluationMode);
    } catch (error) { return refusalAnswer(error); } finally { release?.(); }
  }

  // The namespaces and resource types that a deployment wrote.
  function deploymentProviders(operations) {
    const types = new Set(operations.filter(({ properties }) => properties.provisioningOperation === 'Create' && properties.provisioningState === 'Succeeded')
      .map(({ properties }) => properties.targetResource.resourceType));
    const found = new Map();
    for (const type of types) {
      const [namespace, ...rest] = type.split('/');
      if (!found.has(namespace)) found.set(namespace, []);
      found.get(namespace).push({ resourceType: rest.join('/') });
    }
    return [...found].map(([namespace, resourceTypes]) => ({ namespace, resourceTypes }));
  }

  // A deployment that a recovery starts while another one writes shares the limits of that one. With `inspect`, nothing is
  // written: it is called with the operations of the template, the checks before the first write, for some of them, and what
  // gives the body of one, and its result is the answer.
  function applyMeteredDeployment({ subscriptionId, resourceGroupName, body, caller = null, origin = null, provisioningFault = null, inspect = null, previewVersions, deploymentMode = body.properties?.mode, generated }, outermost, releaseRecordRoom) {
    const originalTemplate = JSON.stringify(body.properties?.template);
    body = withInlineTemplate(body);
    const wantsRecovery = body.properties && Object.hasOwn(body.properties, 'onErrorDeployment');
    let recovery;
    const refusedTemplate = (error, details = []) => {
      if (detached && isTemplateLimit(error)) throw error;
      return { status: error.status ?? 400, body: { error: { code: error.code ?? 'InvalidTemplate', message: error.message, ...(details && { details }) } } };
    };
    try { refuseLinks(body.properties); } catch (error) { return refusedTemplate(error); }
    const template = body.properties?.template;
    if (!template) {
      return {
        status: 400,
        body: {
          error: {
            code: 'InvalidTemplate',
            message: 'Deployment request must include properties.template.',
            details: [],
          },
        },
      };
    }
    if (template.resources === undefined) return envelopedError(400, 'InvalidRequestContent', "Missing required template property 'resources'.");
    // The local executor only applies incremental changes. Recording a
    // successful Complete deployment would imply that omitted resources were removed.
    const requestedMode = body.properties?.mode;
    const mode = typeof requestedMode === 'string' ? requestedMode.toLowerCase() : null;
    if (requestedMode !== undefined && mode !== 'incremental') {
      if (mode === 'complete' && resourceGroupName) {
        return { status: 501, body: { error: { code: 'GlobalStackDeploymentNotImplemented',
          message: 'Complete mode requires deletion of omitted resources, which is not implemented.' } } };
      }
      return { status: 400, body: { error: { code: 'InvalidDeploymentMode',
        message: 'Expected Incremental mode or a resource-group deployment using Complete mode.' } } };
    }
    let expanded, vaultRead = false;
    const checkSiteConfig = id => {
      if (isPrivateSiteConfig(id)) throw Object.assign(new Error(privateSiteConfigMessage), { code: 'GlobalStackWhatIfNotImplemented' });
    };
    const guard = detached ? (id, action) => {
      checkSiteConfig(id);
      const route = providerRouteFromResourceId(id);
      if (route) checkSiteConfig(operationId({ kind: 'resource', providerRoute: route }));
      if (action !== 'read') throw Object.assign(new Error('Remove list functions that can return credentials before previewing.'), { code: 'GlobalStackWhatIfNotImplemented' });
      templateGuard(caller)?.(id, action);
    } : templateGuard(caller);
    const templateLookup = detached ? lookup => rememberingLookup(lookup, resource => {
      checkSiteConfig(resource.id);
      return readableResource(resource);
    }) : rememberingLookup;
    const expansion = {
      inheritedParameters: { [deployerKey]: caller?.deployer, [guardKey]: guard, [generatedKey]: generated, [previewTemplateKey]: detached ? checkPreviewTemplate : undefined },
      deferOutputFailures: Boolean(resourceGroupName),
      template,
      parameters: body.properties?.parameters ?? {},
      subscriptionId,
      resourceGroupName,
      deploymentName: body.name ?? 'deployment',
      deploymentMode,
      deploymentLocation: body.location,
      resourceGroupLocation: store.getResourceGroup(subscriptionId, resourceGroupName)?.location,
      ...templateSources(subscriptionId, guard, () => { vaultRead = true; }),
    };
    try { expanded = expandDeploymentTemplate(expansion); } catch (error) { return refusedTemplate(error); }
    // The values the deployment ran with, so defaults such as utcNow() are reported as evaluated.
    const resolvedParameters = expanded.evaluationContext;
    const responseParameters = deploymentParameterValues(template, expansion.parameters, expanded.evaluationContext);
    const declaresSecret = secretDeclarations(template);
    const steps = [];
    const evidence = recordDeploymentBodies ? recordStepBodies(store, template, expansion.parameters, () => vaultRead) : null;
    const operationRecords = [];
    const deploymentName = body.name ?? 'deployment';
    const deploymentId = resourceGroupName
      ? `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroupName}/providers/Microsoft.Resources/deployments/${deploymentName}`
      : `/subscriptions/${subscriptionId}/providers/Microsoft.Resources/deployments/${deploymentName}`;
    const startedAt = Date.now();
    const existingDeployment = store.getDeployment({ subscriptionId, resourceGroupName, deploymentName });
    function recordStep(step, operationStartedAt) {
      steps.push(step);
      const provided = step.id.includes('/providers/');
      // Extension resources use their final provider namespace, not the parent resource type.
      const parts = step.id.split('/providers/').at(-1).split('/');
      const operationId = randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase();
      operationRecords.push({ id: `${deploymentId}/operations/${operationId}`, operationId, properties: {
        provisioningOperation: 'Create', provisioningState: step.error ? 'Failed' : 'Succeeded',
        timestamp: new Date().toISOString(), duration: `PT${(Date.now() - operationStartedAt) / 1000}S`,
        statusCode: (STATUS_CODES[step.status] ?? String(step.status)).replaceAll(' ', ''),
        statusMessage: step.error ? { status: 'Failed', error: step.error } : null,
        targetResource: { id: step.id,
          resourceType: provided ? `${parts[0]}/${parts.slice(1).filter((_, i) => i % 2 === 0).join('/')}` : 'Microsoft.Resources/resourceGroups',
          resourceName: provided ? parts.slice(1).filter((_, i) => i % 2 === 1).join('/') : step.id.split('/').at(-1),
        },
      } });
    }
    function saveDeployment(outcome) {
      releaseRecordRoom?.();
      try { return store.atomic(() => saveWithSteps(outcome, originalTemplate)); } catch (error) {
        if (!(error instanceof StoreRefusal)) throw error;
      }
      // The outcome matters more than a template that does not fit.
      try { return store.atomic(() => saveWithSteps(outcome)); } catch (error) {
        if (!(error instanceof StoreRefusal)) throw error;
        store.putDeployment({ subscriptionId, resourceGroupName, deploymentName, body: {
          properties: { provisioningState: 'Failed', timestamp: new Date().toISOString(), error: { code: error.code, message: error.message } } } });
        store.putDeploymentOperations({ subscriptionId, resourceGroupName, deploymentName, operations: [] });
        throw error;
      }
    }
    function saveWithSteps({ error, outputs, onErrorDeployment } = {}, templateJson) {
      // The operations of the deployment that this one replaces do not count.
      store.putDeploymentOperations({ subscriptionId, resourceGroupName, deploymentName, operations: [] });
      const saved = store.putDeployment({ subscriptionId, resourceGroupName, deploymentName, body: {
        ...(templateJson ? { templateJson } : {}), id: deploymentId, name: deploymentName, type: 'Microsoft.Resources/deployments', location: body.location,
        ...(body.tags ? { tags: body.tags } : {}),
        properties: { provisioningState: error ? 'Failed' : 'Succeeded', mode: body.properties?.mode ?? 'Incremental',
          parameters: responseParameters,
          timestamp: new Date().toISOString(), duration: `PT${(Date.now() - startedAt) / 1000}S`,
          ...(error ? { error } : { outputs }),
          ...(onErrorDeployment ? { onErrorDeployment } : {}),
          providers: deploymentProviders(operationRecords),
          outputResources: [...new Set(steps.filter(step => !step.error && step.id).map(step => step.id))].map(id => ({ id })),
          globalstackDeploymentSteps: steps,
        },
      } });
      store.putDeploymentOperations({ subscriptionId, resourceGroupName, deploymentName, operations: operationRecords });
      evidence?.keep(store.deployments.get(saved.id.toLowerCase()));
      if (!error && resourceGroupName) rememberDeployment(store, store.deployments.get(saved.id.toLowerCase()), body.properties);
      return saved;
    }
    function failed(result) {
      saveDeployment({ error: result.body?.error ?? result.body });
      return result;
    }
    // Emulator gaps (501, GlobalStack* codes) are not Azure behaviour and keep failing the PUT so they stay visible.
    const isGap = result => result.status === 501 || String(result.body?.error?.code ?? '').startsWith('GlobalStack');
    // A resource that fails during the deployment does not fail the PUT: Azure accepts the deployment and reports
    // Failed with DeploymentFailed and the resource error as inner detail. Template errors still fail the PUT.
    function resourceFailed(result, created) {
      let onErrorDeployment;
      if (recovery) {
        const name = recoveryName(store, { subscriptionId, resourceGroupName, deploymentName }, recovery.name)
          ?? 'rollback-' + randomUUID();
        const retry = applyDeployment({ subscriptionId, resourceGroupName, caller, origin, provisioningFault,
          body: { ...recovery, name } });
        onErrorDeployment = { type: body.properties.onErrorDeployment.type, deploymentName: name,
          provisioningState: retry.body?.properties?.provisioningState === 'Succeeded' ? 'Succeeded' : 'Failed' };
      }
      const inner = result.deploymentError ?? result.body?.error ?? result.body ?? { code: 'ResourceDeploymentFailure', message: 'A resource deployment operation failed.' };
      return { status: created ? 201 : 200, body: saveDeployment({ onErrorDeployment, error: { code: 'DeploymentFailed',
        message: 'At least one resource deployment operation failed. Please list deployment operations for details.', details: [inner] } }) };
    }
    // The body of an operation as far as it is known before the deployment writes, and the names of the properties that are not.
    function knownBody({ body, evaluationContext }, lookup) {
      const evaluate = value => passing(() => finishArmValue(value, evaluationContext, { __resourceLookup: templateLookup(lookup) }));
      try { return { body: evaluate(body), unknown: [] }; } catch { /* each property by itself */ }
      const properties = {}, missing = [];
      // A property whose own name is open can be any of them.
      if (!plain(body.properties) || Object.keys(body.properties).some(hasDeferredExpression)) return { body: { properties }, unknown: ['principalId', 'principalType', 'roleDefinitionId'] };
      for (const [name, value] of Object.entries(body.properties)) {
        try { properties[name] = evaluate(value); } catch { missing.push(name); }
      }
      return { body: { properties }, unknown: missing };
    }
    // Check known role writes before the deployment mutates resources.
    function roleRefusals(deployed, lookupFor) {
      const refusals = new Map(), earlier = new Map(), assigned = new Set();
      const resources = { get: key => earlier.get(key) ?? store.resources.get(key) };
      let waits = false;
      const definition = route => isRole(route) && /^roleDefinitions\//i.test(route.typePath);
      const pendingDefinitions = new Set();
      const wellFormed = { principalId: '00000000-0000-0000-0000-000000000000', roleDefinitionId: builtinRoleDefinition('acdd72a7-3385-48ef-bd42-f606fba81ae7', subscriptionId).id };
      for (const operation of deployed) {
        waits ||= operation.kind === 'deployment';
        if (!isRole(operation.providerRoute)) continue;
        const { providerRoute, apiVersion } = operation, id = operationId(operation), { body, unknown } = knownBody(operation, lookupFor(operation));
        const assignment = !definition(providerRoute), open = ['principalId', 'roleDefinitionId'].some(name => unknown.includes(name));
        // The validation stops at the first missing value, so these let it check the others. Nothing is compared with them.
        for (const [name, value] of assignment ? Object.entries(wellFormed) : []) if (unknown.includes(name)) body.properties[name] = value;
        const key = storedId(id).toLowerCase(), previous = resources.get(key);
        const scope = providerRoute.scopeId ?? `/subscriptions/${providerRoute.subscriptionId}/resourceGroups/${providerRoute.resourceGroupName}`;
        const item = assignment && body?.properties ? { ...body, properties: { ...body.properties, scope } } : body;
        const grantKey = assignment && item?.properties && !open ? assignmentKey(item) : null;
        const assignmentTaken = grantKey && isSubscriptionRole(providerRoute) && !previous
          && (assigned.has(grantKey) || store.resources.linkedTo(grantKey).length > 0);
        const rejected = lockedOperation(store, 'PUT', id) ?? apiVersionError(operation, body) ?? (assignment
          ? assignmentUpdateProblem(previous, body?.properties, unknown)
            ?? (assignmentTaken ? envelopedError(409, 'RoleAssignmentExists', 'The role assignment already exists.')
              : capturedProviderValidation({ store: { resources }, method: 'PUT', resourceType: 'Microsoft.Authorization/roleAssignments',
                providerRoute, body: item }))
          : (unknown.length ? null : roleDefinitionProblem(providerRoute.typePath.split('/')[1], body, providerRoute.subscriptionId)
            ?? roleDefinitionRefusal(caller, id, 'write', previous ? previous.properties?.assignableScopes : [], body.properties.assignableScopes)));
        const definable = assignment && rejected?.body?.error?.code === 'GlobalStackRoleNotSupported'
          && (waits || pendingDefinitions.has(String(body.properties.roleDefinitionId).toLowerCase()));
        if (!assignment && !rejected) {
          if (unknown.length) pendingDefinitions.add(key);
          else earlier.set(key, { type: 'Microsoft.Authorization/roleDefinitions', properties: body.properties });
        }
        if (rejected && !definable) {
          refusals.set(operation, rejected.status === 501 ? rejected : { status: 400, body: { error: { code: 'InvalidTemplateDeployment',
            message: `The template deployment '${deploymentName}' is not valid according to the validation procedure. See inner errors for details.`,
            details: [rejected.body.error] } } });
        }
        if (!grantKey || rejected && !definable) continue;
        earlier.set(id.toLowerCase(), item);
        assigned.add(grantKey);
      }
      return refusals;
    }
    // A template resource is held to the same API versions and regions as a direct request.
    function apiVersionError({ providerRoute, apiVersion }, body) {
      return providerRoute.scopeId && !isSubscriptionRole(providerRoute) && !isRole(providerRoute) || !apiVersion ? null : validateAgainstProviderMetadata({ method: 'PUT', providerCatalog,
        groupLocation: store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)?.location,
        providerRoute, apiVersion, body, findResource: route => store.getResource(route) });
    }
    const starts = new WeakMap(), deep = id => id.split('/', 66).length === 66;
    // Checks that run over a set of expanded operations before any of them is applied.
    function preflight(operations, deployed = operations) {
      const outside = profileDeploymentRefusal(operations);
      if (outside) return outside;
      // A template error in any resource is reported before the first resource is written.
      const invalid = operations.find(operation => operation.kind === 'error');
      if (invalid) return { status: invalid.status, body: { error: { code: invalid.code, message: invalid.message, details: [] } } };
      for (const operation of operations) {
        const { providerRoute } = operation;
        if (detached && operation.kind === 'resource' && isPrivateSiteConfig(operationId(operation))) {
          return previewRefusal(privateSiteConfigMessage);
        }
        const unknown = providerRoute && invalidNamespace(providerRoute.providerNamespace);
        if (unknown) return unknown;
      }
      if (!starts.has(deployed)) {
        const ids = deployed.filter(operation => operation.kind === 'resource').map(operation => operationId(operation).toLowerCase());
        const first = deployed.findIndex(operation => operation.kind === 'deployment');
        starts.set(deployed, { nested: first >= 0, written: new Set(ids), above: new Set(ids.filter(id => !deep(id)).flatMap(id => [...selfAndAbove(id)])), deepWrites: ids.filter(deep), afterNested: new Set(first < 0 ? [] : deployed.slice(first)) });
      }
      const start = starts.get(deployed), { nested, written, above, afterNested, deepWrites } = start;
      // An inline child that this deployment writes, itself or with its parent, is read once the write is done.
      // The same holds for any child when a nested deployment is still to be read.
      const settledResource = id => {
        const key = String(id).toLowerCase(), pending = nested || written.has(key) || written.has(key.split('/').slice(0, -2).join('/'));
        return pending && !store.resources.has(key) ? null : storedResource(id);
      };
      // A role is judged at the start only by what this deployment leaves as it is. A write can change what is above or below it too.
      // So can a nested deployment that waits, if it runs before.
      const untouchedBefore = operation => id => {
        const key = String(id).toLowerCase();
        const overlaps = other => other === key || key.startsWith(other + '/') || other.startsWith(key + '/');
        return afterNested.has(operation) || (deep(key) ? [...written].some(overlaps)
          : above.has(key) || [...selfAndAbove(key)].some(at => written.has(at)) || deepWrites.some(overlaps)) ? null : storedResource(id);
      };
      for (const operation of operations) {
        if (operation.kind !== 'resource' || operation.providerRoute.scopeId) continue;
        const route = operation.providerRoute;
        const network = route.providerNamespace === 'Microsoft.Network'
          && /^(?:(?:networkSecurityGroups|applicationSecurityGroups)\/[^/]+|serviceEndpointPolicies\/[^/]+(?:\/serviceEndpointPolicyDefinitions\/[^/]+)?|routeTables\/[^/]+(?:\/routes\/[^/]+)?)$/i.test(route.typePath);
        if (!network && !(route.providerNamespace === 'Microsoft.Storage' && /^storageAccounts\/[^/]*$/i.test(route.typePath))) continue;
        // Check the entire sibling set before the first write. A body that reads a
        // resource the deployment has yet to create is checked when it is written.
        let evaluated;
        try { evaluated = passing(() => finishArmValue(operation.body, operation.evaluationContext, {
          __resourceLookup: templateLookup(settledResource) })); }
        catch { continue; }
        // An expression that gives a wrong type now can give a right one after an earlier write.
        const early = (key, right) => !isDeepStrictEqual(operation.body?.[key], evaluated?.[key]) && !right(evaluated?.[key]);
        // The other fields are still checked here, with a stand-in for the open one.
        if (!network && early('properties', value => value == null || typeof value === 'object' && !Array.isArray(value))) evaluated = { ...evaluated, properties: undefined };
        if (!network && early('location', value => typeof value === 'string')) evaluated = { ...evaluated, location: 'eastus' };
        const largeState = operation.body?.properties?.largeFileSharesState;
        if (!network && !isDeepStrictEqual(largeState, evaluated?.properties?.largeFileSharesState)) {
          // An expression can depend on a write that is still to come, so it is checked when it is written.
          evaluated = { ...evaluated, properties: { ...evaluated?.properties, largeFileSharesState: undefined } };
        }
        const rejected = network ? networkSecurityPlane.validateGroup(route, operation.apiVersion, evaluated ?? {})
          : capturedProviderValidation({ method: 'PUT', resourceType: 'Microsoft.Storage/storageAccounts', body: evaluated ?? {}, providerRoute: route,
            stored: store.resources.get(operationId(operation).toLowerCase()) });
        if (rejected?.status === 501) return rejected;
        if (rejected) return { status: 400, body: { error: { code: 'InvalidTemplateDeployment',
          message: `The template deployment '${body.name ?? 'deployment'}' is not valid according to the validation procedure. See inner errors for details.`,
          details: [rejected.body?.error ?? { code: 'InvalidRequestContent', message: 'The resource definition is not valid.' }] } } };
      }
      for (const operation of operations) {
        if (operation.kind !== 'resource' || operation.providerRoute.providerNamespace !== 'Microsoft.App'
          || operation.providerRoute.typePath.split('/')[0] !== 'managedEnvironments'
          || operation.providerRoute.typePath.split('/').length !== 2) continue;
        const error = validateContainerEnvironment(operation.body);
        if (error) return { status: 400, body: { error: { code: 'InvalidTemplateDeployment',
          message: `The template deployment '${body.name ?? 'deployment'}' is not valid according to the validation procedure. See inner errors for details.`,
          details: [{ code: 'ValidationForResourceFailed', message: "Validation failed for a resource. Check 'Error.Details[0]' for more information.", details: [error] }],
        } } };
      }
      // Authorization preflight for opt-in caller authorization: every resource write before any is applied, as Azure does.
      if (armAuthorizer && caller) {
        for (const operation of operations) {
          // A nested deployment is a write too. Of its two links, the one that starts it has an end.
          const nestedStart = operation.kind === 'deployment' || Boolean(operation.end);
          if (operation.kind !== 'resourceGroup' && !operation.providerRoute && !nestedStart) continue;
          const route = operation.providerRoute;
          const id = operationId(operation);
          const type = operation.kind === 'resourceGroup' ? 'Microsoft.Resources/subscriptions/resourceGroups' : nestedStart ? 'Microsoft.Resources/deployments'
            : `${route.providerNamespace}/${route.typePath.split('/').filter((_, index) => index % 2 === 0).join('/')}`;
          let requested = null;
          if (/^microsoft\.authorization\/roleassignments$/i.test(type)) {
            const { body, unknown } = knownBody(operation, untouchedBefore(operation));
            requested = { existingId: id, properties: body?.properties ?? null, pending: unknown };
          }
          if (!armAuthorizer.allowed(caller, id, `${type}/write`, requested)) {
            return { status: 400, body: { error: { code: 'InvalidTemplateDeployment',
              message: `The template deployment '${deploymentName}' is not valid according to the validation procedure. See inner errors for details.`,
              details: [armAuthorizer.denial(caller, id, `${type}/write`)] } } };
          }
        }
      }
      start.refusals ??= roleRefusals(deployed, untouchedBefore);
      const refused = operations.find(operation => start.refusals.has(operation));
      if (refused) return start.refusals.get(refused);
      // Preflight stops on conclusive denials. Unresolved references and omitted mount keys are checked at the write.
      for (const operation of policy.hasAssignments() ? operations : []) {
        let target;
        if (operation.kind === 'resourceGroup') {
          target = { id: `/subscriptions/${operation.subscriptionId}/resourceGroups/${operation.name}`, type: resourceGroupType, name: operation.name, body: operation.body };
        } else if (operation.kind === 'resource') {
          const route = operation.providerRoute;
          const type = `${route.providerNamespace}/${route.typePath.split('/').filter((_, index) => index % 2 === 0).join('/')}`;
          if (isPolicyResourceType(type)) continue;
          let evaluated;
          try { evaluated = passing(() => finishArmValue(operation.body, operation.evaluationContext, {
            __resourceLookup: templateLookup(settledResource) })); }
          catch { continue; }
          // Policy judges the restored vault, once it is written.
          if (type.toLowerCase() === 'microsoft.keyvault/vaults' && recoversVault(evaluated)) continue;
          const setting = databaseSetting(route);
          if (setting) evaluated.properties = normalizedSettingProperties(setting, evaluated.properties);
          const id = operationId(operation), name = route.typePath.split('/').filter((_, index) => index % 2 === 1).join('/');
          target = withKeptZones(withKeptSettings(store, route, { id, type, name, body: withKeptShareProtocol(type, id, evaluated) }));
          // Policies see the defaults, as they do on a direct write.
          const checked = isRegistryChild(type) && validateRegistryChild(type, target.id, evaluated);
          if (checked && !checked.status) target.body = checked;
        } else continue;
        const gate = policyGate({ ...target, apiVersion: operation.apiVersion ?? null, dryRun: true });
        if (gate.error?.body.error.code === 'GlobalStackPolicyEffectNotSupported' && isRole(operation.providerRoute)) return gate.error;
        if (gate.error?.body.error.code === policyLimitCode) {
          return { status: 400, body: { error: { code: policyLimitCode,
            message: `The template deployment '${deploymentName}' was not started, because a policy could not be evaluated within the limits of the emulator. Please see details for more information.`,
            details: [{ ...gate.error.body.error, target: target.name }] } } };
        }
        if (gate.error?.status === 501 && target.type === 'Microsoft.App/containerApps') return gate.error;
        if (gate.error?.status === 403) {
          return { status: 400, body: { error: { code: 'InvalidTemplateDeployment',
            message: `The template deployment '${deploymentName}' failed because of policy violation. Please see details for more information.`,
            details: [gate.error.body.error] } } };
        }
      }
      // The checks above skip a body they cannot evaluate; one that passed a limit must not reach the first write.
      const limit = exceededTemplateLimit();
      return limit ? { status: limit.status, body: { error: { code: limit.code, message: limit.message, details: [] } } } : null;
    }
    const written = outermost ? writtenPart : evaluate => evaluate();
    const resourceLookup = id => {
      if (typeof id !== 'string') return null;
      // The parsers ignore what follows the name, and the caller's roles were checked for the whole ID.
      const earlier = /\/deployments\/[^/]+$/i.test(id) ? parseSubscriptionDeploymentRoute(id) ?? parseResourceGroupDeploymentRoute(id) : null;
      if (earlier) {
        const deployment = store.getDeployment(earlier);
        delete deployment?.properties?.globalstackDeploymentSteps;
        return deployment;
      }
      const group = parseResourceGroupRoute(id);
      if (group?.resourceGroupName && !group.rest.length) return store.getResourceGroup(group.subscriptionId, group.resourceGroupName);
      const route = providerRouteFromResourceId(id);
      if (!route) return storedResource(id);
      const setting = databaseSetting(route);
      if (!setting) return store.getResource(route) ?? storedResource(id);
      const result = databaseSettingRequest(route, setting, 'GET');
      return result.status === 200 ? result.body : null;
    };
    // list*() template functions served by an emulated POST action; null leaves the expression unimplemented.
    const listAction = (id, action, apiVersion) => {
      const route = typeof id === 'string' ? providerRouteFromResourceId(id) : null;
      const trigger = route && String(action).toLowerCase() === 'listcallbackurl' ? workflowTriggerActionRoute({ ...route, typePath: `${route.typePath}/listCallbackUrl` }) : null;
      if (!trigger || !workflowRunner || !origin) return null;
      const result = workflowRunner.listCallbackUrl({ workflowName: trigger.workflowName, triggerName: trigger.triggerName, origin,
        subscriptionId: route.subscriptionId, resourceGroupName: route.resourceGroupName, apiVersion });
      if (result.error) { const error = new Error(result.error.message); error.code = result.error.code; error.status = result.error.status; throw error; }
      return result.body;
    };
    let firstFailure = null;
    const undone = new Set();
    // One step: `failed` is the error of a resource, `refused` an error before the write, and neither is a success.
    function applyOperation(operation) {
      if (operation.kind === 'link') return {};
      const operationStartedAt = Date.now();
      if (operation.kind === 'resourceGroup') {
        if (detached) return { stop: previewRefusal('Deploy resource groups separately before running group what-if.') };
        evidence?.resolved(steps.length, operation.body);
        const result = putResourceGroupWithPolicy(operation.subscriptionId, operation.name, operation.body);
        if (result.error) {
          recordStep({ operation: 'PUT', id: operationId(operation), status: result.error.status, error: result.error.body.error }, operationStartedAt);
          return { failed: result.error };
        }
        recordStep({
          operation: 'PUT',
          id: result.resourceGroup.id,
          status: result.created ? 201 : 200,
        }, operationStartedAt);
        return {};
      }
      if (operation.kind === 'deployment') {
        // A nested deployment whose parameters read resources is expanded now that its dependencies exist.
        let nested;
        try { nested = operation.expand({ __resourceLookup: templateLookup(resourceLookup), __listAction: listAction, __undone: undone }); }
        catch (error) { return { refused: refusedTemplate(error, null) }; }
        const rejected = preflight(nested.operations);
        return rejected ? { refused: rejected } : applyOperations(nested.operations);
      }
      let evaluatedBody;
      const readers = { __resourceLookup: templateLookup(resourceLookup), __listAction: listAction, __undone: undone };
      try { evaluatedBody = written(() => finishArmValue(operation.body, operation.evaluationContext, readers), operation.deployments?.[0]); }
      catch (error) { return { refused: { status: error.status ?? 400, body: { error: { code: error.code ?? 'InvalidTemplate', message: error.message } } } }; }
      const operationType = `${operation.providerRoute.providerNamespace}/${operation.providerRoute.typePath.split('/').filter((_, index) => index % 2 === 0).join('/')}`;
      const setting = databaseSetting(operation.providerRoute);
      if (setting) evaluatedBody.properties = normalizedSettingProperties(setting, evaluatedBody.properties);
      evidence?.resolved(steps.length, operationType.toLowerCase() === 'microsoft.app/managedenvironments/daprcomponents'
        ? componentSecretNames(evaluatedBody) : appSecretMetadata(operationType, withoutStorageAndClusterSecrets(evaluatedBody, operationType)));
      if (isPolicyResourceType(operationType)) {
        if (detached) return { stop: previewRefusal(`Cannot preview ${operationType}. Deploy policy resources separately.`) };
        const route = operation.providerRoute;
        const scope = route.scopeId ?? (route.resourceGroupName ? `/subscriptions/${route.subscriptionId}/resourceGroups/${route.resourceGroupName}` : `/subscriptions/${route.subscriptionId}`);
        const [segment, policyName] = route.typePath.split('/');
        const policyResult = identityRefusal(caller, operationId(operation), `${operationType}/write`, evaluatedBody) ?? policy.putPolicyResource({ scope, collection: policyCollection(segment), name: policyName, body: evaluatedBody });
        recordStep({ operation: 'PUT', id: `${scope}/providers/${route.providerNamespace}/${route.typePath}`, status: policyResult.status,
          error: policyResult.status >= 400 ? policyResult.body?.error : undefined }, operationStartedAt);
        return policyResult.status >= 400 ? { failed: policyResult } : {};
      }
      // What an earlier step wrote can change a value that the check before the deployment read.
      const action = `${operationType}/write`, id = operationId(operation);
      const denied = armAuthorizer && caller && isRole(operation.providerRoute)
        && !armAuthorizer.allowed(caller, id, action, { existingId: id, properties: evaluatedBody?.properties ?? null })
        ? { status: 403, body: { error: armAuthorizer.denial(caller, id, action) } } : null;
      let result = denied ?? apiVersionError(operation, evaluatedBody) ?? identityRefusal(caller, id, action, evaluatedBody) ?? putProviderResource({ ...operation, caller, body: evaluatedBody, provisioningFault: provisioningFault ? target => provisioningFault({ ...target, template: true }) : null });
      if (result.status === 202 || result.asyncOperation) {
        for (let attempt = 0; attempt < 6; attempt += 1) {
          const ready = store.getResource(operation.providerRoute);
          if (ready?.properties?.provisioningState === 'Succeeded') break;
          if (ready?.properties?.provisioningState === 'Failed') {
            result = { status: 409, body: { error: result.deferredProvisioningError ?? {
              code: 'ResourceDeploymentFailure', message: 'The resource reached a failed provisioning state.',
            } } };
            break;
          }
          if (attempt === 5) result = { status: 501, body: { error: {
            code: 'GlobalStackDeploymentNotImplemented', message: 'The resource did not reach a terminal state within the supported local deployment lifecycle.',
          } } };
        }
      }
      previewVersions?.set(id.toLowerCase(), operation.apiVersion);
      recordStep({
        operation: 'PUT',
        id,
        status: result.status,
        error: result.status >= 400 ? result.body?.error ?? result.body : undefined,
      }, operationStartedAt);
      return [200, 201, 202].includes(result.status) ? {} : { failed: result };
    }
    // After a failed step the rest still runs, except what depends on it. Gives `stop`, the answer that ends the
    // deployment at once, or `failed` when a step failed or did not run.
    function applyOperations(operations) {
      const progress = deploymentProgress(undone);
      let complete = true;
      for (const operation of operations) {
        const startedAt = Date.now();
        const { stop, failed: failure, refused } = progress.blocked(operation) ? { failed: true } : applyOperation(operation);
        if (stop) return { stop };
        const result = failure ?? refused;
        if (result && result !== true) {
          // A gap in the emulator stays visible, and so does a template error unless a resource failed before it.
          if (isGap(result) || (refused && (!firstFailure || exceededTemplateLimit()))) return { stop: result };
          if (refused) recordStep({ operation: 'PUT', id: operationId(operation), status: refused.status, error: refused.body.error }, startedAt);
          firstFailure ??= result;
        }
        progress.finish(operation, !result);
        if (result) complete = false;
      }
      return complete ? {} : { failed: true };
    }
    if (inspect) {
      return inspect(expanded.operations, (...checked) => preflight(checked, expanded.operations),
        (operation, onMissing) => finishArmValue(operation.body, operation.evaluationContext, { __resourceLookup: templateLookup(id => storedResource(id) ?? onMissing(id)) }));
    }
    const rejected = preflight(expanded.operations);
    if (rejected) return rejected;
    if (wantsRecovery) {
      const scope = { subscriptionId, resourceGroupName, deploymentName };
      recovery = recoveryTarget(store, scope, body.properties);
      if (!recovery) {
        // A known API version error can be reported without applying an unsupported recovery request.
        for (const operation of expanded.operations) {
          if (operation.kind !== 'resource') continue;
          const result = apiVersionError(operation, operation.body);
          const error = result?.body.error;
          if (error?.code !== 'NoRegisteredProviderFound' && error?.code !== 'InvalidResourceType') continue;
          recordStep({ operation: 'PUT', id: operationId(operation), status: result.status, error }, startedAt);
          return resourceFailed(result, !existingDeployment);
        }
        return unsupportedRecovery(scope, body.properties);
      }
    }
    if (outermost) startTemplateWrites();
    const { stop } = applyOperations(expanded.operations);
    if (stop) return failed(stop);
    if (firstFailure) return resourceFailed(firstFailure, !existingDeployment);
    function recordOutputEvaluation(error) {
      const operationId = randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase();
      operationRecords.push({ id: `${deploymentId}/operations/${operationId}`, operationId, properties: {
        provisioningOperation: 'EvaluateDeploymentOutput', provisioningState: error ? 'Failed' : 'Succeeded',
        timestamp: new Date().toISOString(), statusCode: error ? 'BadRequest' : 'OK',
        statusMessage: error ? { status: 'Failed', error } : null,
      } });
    }
    function outputFailure() {
      // Raw evaluator messages may contain parameter values. Keep them out of history.
      const error = { code: 'DeploymentOutputEvaluationFailed', message: 'A deployment output could not be evaluated.' };
      recordOutputEvaluation(error);
      return { status: existingDeployment ? 200 : 201, body: saveDeployment({ error }) };
    }
    if (expanded.outputFailed) return outputFailure();
    // An output name can be an expression. Keep its declaration key for secure type checks.
    const outputKeys = new Map();
    let outputs, missingOutput;
    try {
      outputs = written(() => finishArmValue(expanded.outputs, expanded.evaluationContext, {
        __resourceLookup: templateLookup(id => {
          const value = resourceLookup(id);
          if (recovery && !value && providerRouteFromResourceId(id)) missingOutput = id;
          return value;
        }), __listAction: listAction }, outputKeys));
    } catch (error) {
      if (resourceGroupName && error.evaluationFailed && (!detached || error.code !== 'GlobalStackWhatIfNotImplemented')) return outputFailure();
      if (recovery && missingOutput && error.code === 'ResourceNotFound') {
        const detail = { code: error.code, message: error.message };
        recordStep({ id: missingOutput, status: 404, error: detail }, startedAt);
        operationRecords.at(-1).properties.provisioningOperation = 'Read';
        return resourceFailed({ status: 404, body: { error: detail } }, !existingDeployment);
      }
      return failed({ status: error.status ?? 400, body: { error: { code: error.code ?? 'InvalidTemplate', message: error.message } } });
    }
    // Answering a nullable output with value: null is a local choice, not a recorded response.
    if (resourceGroupName && Object.entries(outputs).some(([name, output]) =>
      !(output.value === null && template.outputs[outputKeys.get(name)].nullable === true)
        && typeof output.type === 'string' && !parameterTypeMatches(output.type, output.value))) return outputFailure();
    if (resourceGroupName && Object.keys(outputs).length) recordOutputEvaluation();
    // Match observed ARM response casing without changing template evaluation.
    for (const [name, output] of Object.entries(outputs)) {
      // Redacting history after resources are written must not exhaust the write budget.
      const { $ref } = template.outputs[outputKeys.get(name)];
      if (declaresSecret({ type: output.type, $ref }, { metered: false })) delete output.value;
      if (String(output.type).toLowerCase() === 'string') output.type = 'String';
      if (String(output.type).toLowerCase() === 'array') output.type = 'Array';
    }
    return { status: resourceGroupName && existingDeployment ? 200 : 201, body: saveDeployment({ outputs }) };
  }

  /** A request for a role assignment at a resource or a subscription, which `route` names as its scopeId. */
  async function handleScopedRoleAssignment(req, res, method, route, apiVersion) {
    if (method === 'PUT') {
      const result = putProviderResource({ providerRoute: route, apiVersion, body: await readBody(req) });
      return sendJson(res, result.status, result.body);
    }
    const resource = store.getResource(route);
    if (method === 'GET') {
      if (!resource) return sendError(res, 404, 'RoleAssignmentNotFound', `The role assignment '${route.typePath.split('/')[1]}' is not found.`);
      return sendJson(res, 200, resource);
    }
    if (method === 'DELETE') {
      if (!resource) return sendJson(res, 204);
      store.deleteResource(route);
      if (typeof onResourceDelete === 'function') onResourceDelete({ providerRoute: route, resourceType: 'Microsoft.Authorization/roleAssignments', resource });
      return sendJson(res, 200, resource);
    }
    return sendError(res, 405, 'MethodNotAllowed', 'This operation is not supported for role assignments.');
  }

  function sendRoleAssignments(res, scope, url) {
    const value = listRoleAssignments(store, scope, url.searchParams.get('$filter'));
    if (!value) return sendError(res, 501, 'NotImplemented', "Only the $filter clauses atScope() and principalId eq '<id>', alone or joined by 'and', are implemented for role assignments.");
    return sendJson(res, 200, { value });
  }

  const issuedOperations = new Set();
  // An issued operation that is no longer kept polls as Succeeded, which one that failed must not.
  const rememberOperation = id => { if (store.asyncOperations.get(id)?.terminalStatus !== 'Failed') issuedOperations.add(id); };
  // Many polling addresses are in the subscription, where a caller with a role in one group may not read. Whoever started
  // an operation may poll it. Other addresses, such as that of a new resource, need a role. So does that of a
  // deployment, which is read by its name and may since have been replaced by another caller.
  // Kept as long as issuedOperations, so that an address that still answers does so for its caller.
  const pollers = new Map();
  function rememberPoll(caller, address) {
    if (!caller || caller.owner || /\/microsoft\.resources\/deployments\//i.test(address) || !/\/(\w*operation(statuses|results)|locations\/[^/]+\/operations)\/[^/?]+(\?|$)/i.test(address)) return;
    pollers.set(new URL(address, 'http://localhost').pathname.toLowerCase(), caller.principal);
  }
  const handle = (req, res) => withRequestBudget(() => handleRequest(req, res));
  if (detached) handle.deploy = request => {
    const versions = new Map(), answer = applyDeployment({ ...request, previewVersions: versions });
    return { versions, answer: previewRemediation ?? answer };
  };
  return handle;
  async function handleRequest(req, res) {
    withArmResponseHeaders(req, res, rememberOperation, address => rememberPoll(req.armCaller, address));
    if (store.heldProvisioning.size) store.settleHeldProvisioning();
    const startedAt = Date.now();
    let pathname = '/';
    const method = req.method.toUpperCase();
    const storageSuffix = storageEndpointSuffixFor(req.headers['user-agent'], storageEndpointSuffix, req.headers.host);
    const keyVaultSuffix = keyVaultEndpointSuffixFor(req.headers['user-agent'], req.headers.host);
    req.armResourceExists = (at, typePath) => Boolean(store.getResource({ subscriptionId: at.subscriptionId, resourceGroupName: at.resourceGroup, providerNamespace: at.namespace, typePath }));
    const diagnostics = req.headers['x-globalstack-diagnostics'] === 'include';
    const origin = storageSuffix || keyVaultSuffix ? facadeOrigin(req) : null;
    const addresses = { storage: storageSuffix ? { origin, suffix: storageSuffix } : null,
      keyVault: keyVaultSuffix ? { origin, suffix: keyVaultSuffix } : null };
    if (origin || diagnostics) setResponseReplacer(res, createArmResponseReplacer({ ...addresses, diagnostics }));

    try {
      const requestPath = armRequestPath(req.url), { url } = requestPath;
      pathname = requestPath.pathname;
      // Authorize a status read at the deployment itself, including under a profile.
      const deploymentPoll = method === 'GET' && /^(\/subscriptions\/[^/]+(?:\/resourceGroups\/[^/]+)?\/providers\/Microsoft\.Resources\/deployments\/[^/]+)\/operationStatuses\/[^/]+$/i.exec(pathname);
      if (deploymentPoll) pathname = deploymentPoll[1];
      if (armAuthorizer && !isPublicArmRoute(method, pathname)) {
        req.armCaller = await armAuthorizer.caller(req);
        if (!req.armCaller) return sendJson(res, 401, { error: { code: 'InvalidAuthenticationToken', message: 'The access token is invalid.' } });
        const subscriptionError = authorizeRequest({ headers: { authorization: `Bearer ${localIdentity.accessToken}` } }, method, pathname);
        if (subscriptionError) return sendJson(res, subscriptionError.status, subscriptionError.body, subscriptionError.headers);
        const target = armRequestAction(method, (method === 'GET' && networkSecurityPlane.operationScope(pathname)) || pathname);
        let requested = null;
        if (target && /^microsoft\.authorization\/roleassignments\/(write|delete)$/i.test(target.action)) {
          requested = { existingId: target.scope, properties: method === 'PUT' ? (await readBody(req))?.properties ?? null : null };
        }
        // Without an action there is nothing to check a role against, so only the owner and plain tenant reads pass.
        const ownPoll = method === 'GET' && pollers.get(requestPath.pathname.toLowerCase()) === req.armCaller.principal;
        if (!ownPoll && (target ? !armAuthorizer.allowed(req.armCaller, target.scope, target.action, requested) : !req.armCaller.owner && !isTenantRead(method, pathname))) {
          const denied = { status: 403, body: { error: armAuthorizer.denial(req.armCaller, target?.scope ?? pathname, target?.action ?? `${method} (no known action)`) } };
          const listScope = target && filteredListScope(method, pathname);
          if (listScope && armAuthorizer.present(req.armCaller, listScope)) {
            req.readableList = body => { const readable = armAuthorizer.readable(req.armCaller, body); return readable ? { status: 200, body: readable } : denied; };
          // Azure shows a subscription itself to every caller with a role in it.
          } else if (target?.action !== 'Microsoft.Resources/subscriptions/read' || !armAuthorizer.present(req.armCaller, target.scope)) return sendJson(res, denied.status, denied.body);
        }
        if (['PUT', 'PATCH'].includes(method)) {
          const refused = identityRefusal(req.armCaller, target?.scope, target?.action, await readBody(req));
          if (refused) return sendJson(res, refused.status, refused.body);
        }
      } else {
        const authError = authorizeRequest(req, method, pathname);
        if (authError) return sendJson(res, authError.status, authError.body, authError.headers);
      }

      const outside = profile && await profile.refusedRequest(method, pathname, () => readBody(req));
      if (outside) return sendJson(res, outside.status, outside.body);

      // A known but unavailable subscription is distinct from a caller using the wrong identity.
      if (!subscriptionAvailable && /^\/subscriptions\//i.test(pathname)) {
        if (method === 'GET' && /\/providers\/Microsoft\.Network\/(?:private)?dnsZones\/?$/i.test(pathname)) {
          return sendJson(res, 400, { code: 'BadRequest', message: `The specified subscription ${localIdentity.subscriptionId} does not exist` });
        }
        return sendError(res, 404, 'SubscriptionNotFound', `The subscription '${localIdentity.subscriptionId}' could not be found.`);
      }
      if (deploymentPoll) {
        const route = parseResourceGroupDeploymentRoute(pathname) ?? parseSubscriptionDeploymentRoute(pathname);
        const deployment = store.getDeployment(route);
        if (!deployment) return sendError(res, 404, 'DeploymentNotFound', `Deployment '${route.deploymentName}' could not be found.`);
        const { provisioningState: status, error } = deployment.properties;
        return sendJson(res, 200, { status, error });
      }
      const rawSegments = segments(pathname);
      const lowered = rawSegments.map(segment => segment.toLowerCase());
      // An extension resource belongs to the final provider, regardless of the parent type.
      const extension = lowered.at(-3) === 'providers' ? lowered.length - 3 : lowered.length - 4;
      if (lowered[0] === 'subscriptions' && extension >= 2 && lowered[extension] === 'providers' && lowered[extension + 1] === 'microsoft.authorization'
        && lowered[extension + 2] === 'locks') {
        const version = url.searchParams.get('api-version');
        if (!version) return sendError(res, 400, 'MissingApiVersionParameter', 'The api-version query parameter is required.');
        if (!acceptsApiVersion(azureResourceType('Microsoft.Authorization', 'locks'), version)) {
          return sendError(res, 400, 'NoRegisteredProviderFound', "Unsupported management lock API version '" + version + "'.");
        }
        const scope = '/' + rawSegments.slice(0, extension).join('/');
        const result = managementLock(store, method, scope, rawSegments[extension + 3],
          method === 'PUT' ? await readBody(req) : null, url.searchParams.get('$filter') === 'atScope()');
        return sendJson(res, result.status, result.body);
      }
      if (lowered[0] === 'subscriptions' && store.managementLocks.size) {
        const blocked = lockedOperation(store, method, '/' + rawSegments.join('/'));
        if (blocked) return sendJson(res, blocked.status, blocked.body);
      }

      if (method === 'GET' && lowered.length === 7 && lowered[0] === 'subscriptions' && lowered.slice(2).join('/') === 'providers/microsoft.insights/eventtypes/management/values') {
        return activityLog.list(req, res, { url, pathname, subscriptionId: rawSegments[1] });
      }

      if (await policy.handle(req, res, { method, pathname, url, origin: facadeOrigin(req) })) return;

      if (method === 'GET' && ['/_globalstack/health', '/_globalstack/tls/certificate'].includes(pathname) && !started()) {
        res.setHeader('retry-after', '1');
        return sendJson(res, 503, { status: 'starting', error: { code: 'Starting', message: 'Not every listener is open yet. Send the request again in a second.' } });
      }

      if (method === 'GET' && pathname === '/_globalstack/health') {
        const namespaces = await messaging?.(req);
        return sendJson(res, 200, {
          status: 'ok',
          service: 'globalstack-azure-control-plane',
          version: globalstackVersion,
          ...(endpoints ? { endpoints: endpoints() } : {}),
          ...(namespaces ? { messaging: namespaces } : {}),
          ...(tls?.() ? { tls: tls() } : {}),
          time: new Date().toISOString(),
        });
      }

      if (method === 'GET' && pathname === '/_globalstack/tls/certificate') {
        const certificate = tlsCertificate?.();
        if (!certificate) return sendJson(res, 404, { error: { code: 'TlsNotEnabled', message: 'The HTTPS listener is off, so there is no certificate to serve. Set GLOBALSTACK_TLS_PORT.' } });
        res.writeHead(200, { 'content-type': 'application/x-pem-file', 'content-length': Buffer.byteLength(certificate), 'cache-control': 'no-store' });
        return res.end(certificate);
      }

      const stateResult = await handleStateRequest({ req, method, pathname, store, accessToken: localIdentity.accessToken, publicToken: authorization?.publicToken,
        generator: `globalstack-azure/${globalstackVersion}`, onResourcePut, onResourceDelete, contents: stateContents });
      if (stateResult) return sendJson(res, stateResult.status, stateResult.body);
      if (method === 'POST' && pathname === '/_globalstack/preflight') {
        // The group it checks against for a moment would be in the grader's record of what the agent wrote.
        if (evaluationMode) return sendError(res, 403, 'AdministrativeRouteDisabled', 'Preflight is not available while the grader interface is on.');
        const request = await readBody(req), caller = req.armCaller ?? null, subscriptionId = activeSubscriptionId();
        for (const name of ['resourceGroup', 'location']) {
          if (request?.[name] !== undefined && (typeof request[name] !== 'string' || !request[name])) return sendError(res, 400, 'InvalidRequestContent', `'${name}' must be a string that is not empty.`);
        }
        return sendJson(res, 200, preflightReport({ store, subscriptionId, request, policyAssigned: policy.hasAssignments(),
          validate: (route, deployment, generated) => validateTemplate(caller, route, deployment, generated),
          inspect: (route, deployment, inspect, generated) => applyDeployment({ ...route, caller, origin: facadeOrigin(req), body: deployment, inspect, generated }),
          checkGroup: (name, group) => checkResourceGroup(subscriptionId, name, group, true).error ?? null, readSecret: secretReference,
          namesTaken: { 'microsoft.storage/storageaccounts': storageNameAvailability, 'microsoft.web/sites': siteNameAvailability, 'microsoft.keyvault/vaults': vaultNameAvailability } }));
      }
      const local = await localRoute?.({ req, method, pathname });
      if (local) return sendJson(res, local.status, local.body, local.headers);

      const callsResult = flow && handleCallsRequest({ req, method, pathname, query: url.searchParams, flow, accessToken: localIdentity.accessToken, publicToken: authorization?.publicToken });
      if (callsResult) return sendJson(res, callsResult.status, callsResult.body);
      if (method === 'GET' && pathname === checkPath) return sendJson(res, 200, { findings: securityFindings(store) });

      if (method === 'GET' && pathname === '/_globalstack/capabilities') {
        return sendJson(res, 200, {
          tier1: tier1Capabilities.map(summarizeCapability),
          tier2: tier2Capabilities.map(summarizeCapability),
          all: supportedCapabilities.map(summarizeCapability),
          officialEmulators: officialEmulatorOptions,
        });
      }

      if (method === 'GET' && pathname === '/_globalstack/coverage') {
        return sendJson(res, 200, buildHybridCoverage());
      }

      if (method === 'GET' && pathname === '/metadata/endpoints') {
        return sendJson(res, 200, azureEnvironmentMetadata(facadeOrigin(req), { storageSuffix: storageEndpointSuffix ?? loopbackStorageSuffix }));
      }

      if (method === 'GET' && pathname.endsWith('/.well-known/openid-configuration')) {
        return sendJson(res, 200, openIdConfiguration(req, pathname));
      }

      if (method === 'GET' && pathname.endsWith('/discovery/v2.0/keys')) {
        return sendJson(res, 200, { keys: [] });
      }

      if (method === 'POST' && (pathname.endsWith('/oauth2/token') || pathname.endsWith('/oauth2/v2.0/token'))) {
        const body = await readBody(req);
        const tokenError = validateTokenRequest(pathname, body);
        // The administrator gets its management token here. Any other client or audience gets a token of the local authority.
        const audience = String(body.scope || body.resource || '');
        if (authorization?.signIn && (tokenError || audience && !/^https:\/\/management\.(azure\.com|core\.windows\.net)\//i.test(`${audience}/`))) {
          // The first version of the endpoint names a resource in place of a scope.
          const form = body.scope || !body.resource ? body : { ...body, scope: `${String(body.resource).replace(/\/$/, '')}/.default` };
          const forwarded = Readable.from([Buffer.from(new URLSearchParams(form).toString())]);
          return void await authorization.signIn(Object.assign(forwarded, { method, url: pathname.replace(/\/oauth2\/token$/, '/oauth2/v2.0/token'), headers: req.headers }), res);
        }
        if (tokenError) return sendJson(res, tokenError.status, tokenError.body);
        return sendJson(res, 200, tokenResponse());
      }

      if (method === 'GET' && pathname === '/v1.0/me') {
        const caller = req.armCaller;
        if (!caller?.signedInUser) return sendError(res, 400, 'BadRequest', '/me request is only valid with delegated authentication flow.');
        try {
          return sendJson(res, 200, graphEntity(url, 'users/$entity', {
            id: caller.principal, displayName: caller.displayName, userPrincipalName: caller.userPrincipalName,
          }));
        } catch (error) {
          if (error.status !== 400) throw error;
          return sendError(res, error.status, error.code, error.message);
        }
      }

      if (method === 'GET' && pathname.startsWith('/v1.0/servicePrincipals')) {
        const { objectId: id, clientId: appId } = localIdentity;
        const principal = { id, appId, displayName: 'GlobalStack local identity', servicePrincipalNames: [appId] };
        const filters = url.searchParams.getAll('$filter');
        if (pathname === `/v1.0/servicePrincipals/${id}` && !filters.length) return sendJson(res, 200, principal);
        if (pathname === '/v1.0/servicePrincipals' && filters.length === 1) {
          const filter = filters[0].trim();
          const match = /^servicePrincipalNames\/any\s*\(\s*(?<item>[A-Za-z_]\w*)\s*:\s*\k<item>\s+eq\s+'(?<value>(?:[^']|'')*)'\s*\)$/.exec(filter)
            ?? /^appId\s+eq\s+'(?<value>(?:[^']|'')*)'$/.exec(filter);
          if (match) return sendJson(res, 200, { value: match.groups.value.toLowerCase() === appId.toLowerCase() ? [principal] : [] });
        }
      }

      if (method === 'GET' && lowerSegments(pathname).join('/') === 'tenants') {
        return sendJson(res, 200, {
          value: [
            {
              id: `/tenants/${localIdentity.tenantId}`,
              tenantId: localIdentity.tenantId,
              tenantCategory: 'Home',
            },
          ],
        });
      }

      const deletionResult = /^\/subscriptions\/[^/]+\/providers\/microsoft\.resources\/operationresults\/[^/]+$/i.test(pathname);
      if (method === 'GET' && deletionResult) {
        const { expiry, status } = completedDeletions.get(pathname.toLowerCase()) ?? {};
        if (!expiry || expiry < Date.now()) return sendError(res, 404, 'OperationNotFound', 'The deletion operation was not found.');
        res.writeHead(status); res.end(); return;
      }

      const polled = method === 'GET' && operationKey(`/${rawSegments.map(encodeURIComponent).join('/')}`);
      if (polled) {
        const operationStatus = store.asyncOperationStatus?.(polled), privateDns = polled.startsWith('/');
        if (privateDns && (operationStatus ? operationStatus.status === 'Succeeded' : issuedOperations.has(polled))) {
          return sendJson(res, 200, lowered.at(-2) === 'privatednsoperationresults' ? {} : { status: 'Succeeded' });
        }
        if (operationStatus) {
          return sendJson(res, privateDns && operationStatus.status === 'InProgress' ? 202 : 200, operationStatus, operationStatus.status === 'InProgress'
            ? { 'retry-after': String(store.asyncOperations.get(polled).retryAfterSeconds) } : {});
        }
        // Captured from Azure on 2026-12-10 for an operation ID it never issued.
        if (!issuedOperations.has(polled)) {
          return sendJson(res, 404, { message: `No HTTP resource was found that matches the request URI 'https://management.azure.com${req.url}'.` });
        }
        // A completed create has no pending work, even if the resource ID has been reused.
        if (!polled.startsWith('completed-')) store.completeAsyncProvisioning();
        return sendJson(res, 200, {
          status: 'Succeeded',
          properties: {
            provisioningState: 'Succeeded',
          },
        });
      }

      if (method === 'GET' && lowered.join('/') === 'providers/microsoft.resources/operations') {
        return sendJson(res, 200, providerOperations());
      }

      if (computePlane.handleSubscriptionRoute({ res, method, pathname, url })) return;
      if (networkSecurityPlane.handleSubscriptionRoute({ res, method, pathname })) return;
      if (await containerGroupPlane.handleSubscriptionRoute({ req, res, method, pathname, url })) return;

      if (method === 'GET' && lowered.length === 3 && lowered[0] === 'providers' && lowered[1] === 'microsoft.web' && ['webappstacks', 'functionappstacks'].includes(lowered[2])) {
        return sendJson(res, 200, { value: webStackCatalog(lowered[2]), nextLink: null, id: null });
      }
      const scopeTags = handleScopeTags({ store, method, pathname, body: ['PUT', 'PATCH'].includes(method) && /\/tags\/default$/i.test(pathname) ? await readBody(req) : null });
      if (scopeTags) {
        if (scopeTags.body === null) { res.writeHead(scopeTags.status); res.end(); return; }
        return sendJson(res, scopeTags.status, scopeTags.body);
      }
      if (method === 'GET' && lowered.length === 7 && lowered[0] === 'subscriptions' && lowered[2] === 'resourcegroups'
        && lowered[4] === 'providers' && lowered[5] === 'microsoft.resources' && lowered[6] === 'deployments') {
        if (!store.getResourceGroup(rawSegments[1], rawSegments[3])) return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${rawSegments[3]}' could not be found.`);
        const prefix = `/subscriptions/${rawSegments[1]}/resourcegroups/${rawSegments[3]}/providers/microsoft.resources/deployments/`.toLowerCase();
        return sendJson(res, 200, { value: queue.list(prefix) });
      }
      if (method === 'GET' && lowered.length === 5 && lowered[0] === 'subscriptions' && lowered[2] === 'providers'
        && lowered[3] === 'microsoft.web' && lowered[4] === 'georegions') {
        return sendJson(res, 200, { value: webGeoRegions(rawSegments[1]), nextLink: null, id: null });
      }
      if (lowered[0] === 'subscriptions' && rawSegments[1] && rawSegments.length === 2 && method === 'GET') {
        return sendJson(res, 200, localSubscription(rawSegments[1]));
      }
      if (lowered.length === 1 && lowered[0] === 'subscriptions' && method === 'GET') {
        if (armAuthorizer && !armAuthorizer.present(req.armCaller, `/subscriptions/${localIdentity.subscriptionId}`)) return sendJson(res, 200, { value: [], count: { type: 'Total', value: 0 } });
        return sendJson(res, 200, { value: [localSubscription(localIdentity.subscriptionId)], count: { type: 'Total', value: 1 } });
      }

      if (lowered[0] === 'subscriptions' && rawSegments[1] && lowered[2] === 'locations' && method === 'GET') {
        return sendJson(res, 200, { value: subscriptionLocations(rawSegments[1]) });
      }

      if (rawSegments.length === 6 && lowered[0] === 'subscriptions' && lowered.slice(2, 5).join('/') === 'providers/microsoft.authorization/roleassignments') {
        const apiVersion = url.searchParams.get('api-version');
        if (!apiVersion) return sendError(res, 400, 'MissingApiVersionParameter', 'The api-version query parameter is required.');
        const providerRoute = { scopeId: `/subscriptions/${rawSegments[1]}`, subscriptionId: rawSegments[1], resourceGroupName: null,
          providerNamespace: 'Microsoft.Authorization', typePath: `roleAssignments/${rawSegments[5]}` };
        const refused = validateAgainstProviderMetadata({ method, providerCatalog, providerRoute, apiVersion, body: null, findResource: route => store.getResource(route) });
        if (refused) return sendJson(res, refused.status, refused.body);
        return await handleScopedRoleAssignment(req, res, method, providerRoute, apiVersion);
      }

      const namedPath = `/${rawSegments.join('/')}`;
      const definitionPath = /^(\/subscriptions\/([^/]+)(?:\/resourceGroups\/([^/]+))?)\/providers\/Microsoft\.Authorization\/roleDefinitions\/([^/]+)$/i.exec(namedPath);
      if (definitionPath && ['GET', 'PUT', 'DELETE'].includes(method)) {
        const [, scope, subscriptionId, group, name] = definitionPath;
        const apiVersion = url.searchParams.get('api-version');
        const providerRoute = { subscriptionId, resourceGroupName: group ?? null, ...(!group && { scopeId: scope }),
          providerNamespace: 'Microsoft.Authorization', typePath: `roleDefinitions/${name}` };
        if (!apiVersion && method !== 'GET') return missingApiVersion(res);
        const body = method === 'PUT' ? await readBody(req) : undefined;
        const invalid = apiVersion && validateAgainstProviderMetadata({ method, providerCatalog, providerRoute, apiVersion, body });
        if (invalid) return sendJson(res, invalid.status, invalid.body);
        if (method === 'PUT') {
          const result = putProviderResource({ providerRoute, apiVersion, body, caller: req.armCaller, direct: true });
          return sendJson(res, result.status, result.body);
        }
        const key = storedId(namedPath).toLowerCase(), role = store.resources.get(key);
        const builtin = builtinRoleDefinition(name, subscriptionId, apiVersion);
        if (method === 'GET' && (builtin || role)) return sendJson(res, 200, builtin ?? role);
        if (method === 'DELETE') {
          if (!roleGuid(namedPath)) return sendError(res, 400, 'InvalidRequestContent', 'A role definition ID requires a GUID.');
          if (builtin) return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'A built-in role cannot be deleted.');
          if (!role) return sendJson(res, 204);
          const refused = roleDefinitionRefusal(req.armCaller, namedPath, 'delete', role.properties?.assignableScopes);
          if (refused) return sendJson(res, refused.status, refused.body);
          const assigned = assignedRoleRefusal(key);
          if (assigned) return sendJson(res, assigned.status, assigned.body);
          store.resources.delete(key);
          return sendJson(res, 200, role);
        }
      }
      const roleDefinitionPath = method === 'GET' ? /^\/subscriptions\/([^/]+)(?:\/.+)?\/providers\/Microsoft\.Authorization\/roleDefinitions(?:\/([^/]+))?$/i.exec(namedPath) : null;
      if (roleDefinitionPath) {
        const apiVersion = url.searchParams.get('api-version');
        const custom = store.listSubscriptionRoleDefinitions(roleDefinitionPath[1]);
        if (!roleDefinitionPath[2]) {
          const value = listRoleDefinitions({ subscriptionId: roleDefinitionPath[1], apiVersion, filter: url.searchParams.get('$filter'), custom });
          if (!value) return sendError(res, 501, 'NotImplemented', 'This role definition $filter is not implemented.');
          return sendJson(res, 200, { value });
        }
        const [, subscriptionId, id] = roleDefinitionPath;
        const definition = custom.find(item => item.name.toLowerCase() === id.toLowerCase());
        if (definition && rawSegments.length === 6) return sendJson(res, 200, definition);
        if (!definition) {
          const builtin = builtinRoleDefinition(id, subscriptionId, apiVersion);
          if (builtin) return sendJson(res, 200, builtin);
          if (rawSegments.length === 6) {
            if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
              return sendError(res, 400, 'InvalidRoleDefinitionId', 'The role definition ID must be a GUID.');
            }
            return sendError(res, 404, 'RoleDefinitionDoesNotExist', 'The requested role definition does not exist.');
          }
        }
      }

      if (method === 'POST' && isVaultNameCheck(rawSegments)) {
        const result = vaultNameAvailability(store, await readBody(req), lowered[4] === 'checkmhsmnameavailability');
        return sendJson(res, result.status, result.body);
      }

      if (method === 'HEAD' && lowered.length === 4 && lowered[0] === 'providers'
        && lowered[1] === 'microsoft.documentdb' && lowered[2] === 'databaseaccountnames') {
        const found = store.resources.ofType('Microsoft.DocumentDB/databaseAccounts').some(account => account.name.toLowerCase() === lowered[3]);
        return sendJson(res, found ? 200 : 404);
      }
      if (lowered.length === 8 && lowered[0] === 'subscriptions' && lowered[2] === 'providers'
        && lowered[4] === 'locations' && lowered[3] === 'microsoft.apimanagement' && lowered[6] === 'deletedservices'
        && (method === 'GET' || method === 'DELETE')) {
        const record = store.deletedServices.get(lowered[7]);
        if (record?.id.toLowerCase() !== '/' + lowered.join('/')) {
          return sendError(res, 404, 'ResourceNotFound', `The resource '${rawSegments[7]}' was not found.`);
        }
        if (method === 'GET') return sendJson(res, 200, record);
        store.deletedServices.delete(lowered[7]);
        const location = `${facadeOrigin(req)}/subscriptions/${rawSegments[1]}/providers/Microsoft.Resources/operationStatuses/completed-${randomUUID()}?api-version=2022-09-01`;
        return sendJson(res, 202, undefined, { location, 'retry-after': '0' });
      }
      if (method === 'GET' && lowered.length === 8 && lowered[0] === 'subscriptions' && lowered[2] === 'providers'
        && lowered[4] === 'locations' && lowered[3] === 'microsoft.appconfiguration' && lowered[6] === 'deletedconfigurationstores') {
        return sendError(res, 404, 'ResourceNotFound', `The resource '${rawSegments[7]}' was not found.`);
      }
      if (method === 'POST' && lowered.length === 5 && lowered[0] === 'subscriptions' && lowered[2] === 'providers'
        && lowered[3] === 'microsoft.devices' && lowered[4] === 'checknameavailability') {
        const name = (await readBody(req))?.name;
        if (typeof name !== 'string' || !name.trim()) return sendError(res, 400, 'BadRequest', 'A hub name is required.');
        const taken = store.resources.ofType('Microsoft.Devices/IotHubs').some(hub => hub.name.toLowerCase() === name.toLowerCase());
        return sendJson(res, 200, taken
          ? { nameAvailable: false, reason: 'AlreadyExists', message: `A hub named '${name}' already exists.` }
          : { nameAvailable: true });
      }

      if (['GET', 'DELETE'].includes(method) && lowered.length === 10 && lowered[0] === 'subscriptions' && lowered[2] === 'providers'
        && lowered[3] === 'microsoft.cognitiveservices' && lowered[4] === 'locations' && lowered[6] === 'resourcegroups'
        && lowered[8] === 'deletedaccounts' && url.searchParams.get('api-version') === '2026-03-01') {
        if (method === 'GET') return sendError(res, 404, 'ResourceNotFound', 'The deleted account was not found.');
        if (store.hasResource({ subscriptionId: rawSegments[1], resourceGroupName: rawSegments[7],
          providerNamespace: 'Microsoft.CognitiveServices', typePath: `accounts/${rawSegments[9]}` })) {
          return sendError(res, 409, 'Conflict', 'The account still exists in this resource group.');
        }
        return sendJson(res, 204);
      }

      const deletedVault = deletedVaultResponse({ store, method, segments: rawSegments, origin: facadeOrigin(req), apiVersion: url.searchParams.get('api-version') });
      if (deletedVault) return sendJson(res, deletedVault.status, deletedVault.body, deletedVault.headers);

      if (method === 'POST' && lowered.length === 5 && lowered[0] === 'subscriptions' && lowered[2] === 'providers'
        && lowered[3] === 'microsoft.storage' && lowered[4] === 'checknameavailability') {
        const availability = storageNameAvailability(store, await readBody(req));
        return sendJson(res, availability.status, availability.body);
      }

      if (method === 'POST' && lowered.length === 5 && lowered[0] === 'subscriptions' && lowered[2] === 'providers'
        && lowered[3] === 'microsoft.web' && lowered[4] === 'checknameavailability') {
        const availability = siteNameAvailability(store, await readBody(req));
        return sendJson(res, availability.status, availability.body);
      }

      if (lowered[0] === 'subscriptions' && rawSegments[1] && lowered[2] === 'providers' && !rawSegments[3] && method === 'GET') {
        return sendJson(res, 200, {
          value: providerNamespaces(rawSegments[1]),
        });
      }

      if (lowered[0] === 'subscriptions' && rawSegments[1] && lowered[2] === 'providers' && rawSegments[3] && !rawSegments[4] && method === 'GET') {
        if (!providerNamespaces(rawSegments[1]).some(item => item.namespace.toLowerCase() === lowered[3])) {
          return sendJson(res, 404, { error: { code: 'InvalidResourceNamespace', message: `The resource namespace '${rawSegments[3]}' is invalid.` } });
        }
        return sendJson(res, 200, providerNamespace(rawSegments[3], rawSegments[1]));
      }

      if (lowered[0] === 'subscriptions' && rawSegments[1] && lowered[2] === 'providers' && rawSegments[3] && lowered[4] === 'register' && rawSegments.length === 5 && method === 'POST') {
        return sendJson(res, 200, providerNamespace(rawSegments[3], rawSegments[1]));
      }

      if (method === 'GET' && lowered.length === 5 && lowered[0] === 'subscriptions' && lowered[2] === 'providers'
        && lowered[3] === 'microsoft.resources' && lowered[4] === 'deployments') {
        const prefix = `/subscriptions/${rawSegments[1]}/providers/microsoft.resources/deployments/`.toLowerCase();
        return sendJson(res, 200, { value: queue.list(prefix) });
      }
      const subscriptionDeploymentRoute = parseSubscriptionDeploymentRoute(pathname);
      if (subscriptionDeploymentRoute && rawSegments.length === 7 && lowered[6] === 'validate' && method === 'POST') {
        if (!url.searchParams.get('api-version')) return sendError(res, 400, 'MissingApiVersionParameter', 'The api-version query parameter is required.');
        const result = validateTemplate(req.armCaller, subscriptionDeploymentRoute, await readBody(req));
        return sendJson(res, result.status, result.body);
      }
      if (subscriptionDeploymentRoute && rawSegments.length === 6 && method === 'GET') {
        const deployment = store.getDeployment({
          subscriptionId: subscriptionDeploymentRoute.subscriptionId,
          resourceGroupName: null,
          deploymentName: subscriptionDeploymentRoute.deploymentName,
        });
        if (!deployment) return sendError(res, 404, 'DeploymentNotFound', `Deployment '${subscriptionDeploymentRoute.deploymentName}' could not be found.`);
        return sendJson(res, 200, deployment);
      }

      if (subscriptionDeploymentRoute && rawSegments.length === 6 && method === 'PUT') {
        const body = await readBody(req);
        const result = applyDeployment({
          caller: req.armCaller ?? null,
          origin: facadeOrigin(req),
          provisioningFault: req.provisioningFault,
          subscriptionId: subscriptionDeploymentRoute.subscriptionId,
          resourceGroupName: null,
          body: {
            ...body,
            name: subscriptionDeploymentRoute.deploymentName,
          },
        });
        return sendDeployment(req, res, url, result);
      }

      const resourceGroupDeploymentRoute = parseResourceGroupDeploymentRoute(pathname);
      if (previews && resourceGroupDeploymentRoute && lowered[8] === 'whatif') {
        const version = url.searchParams.get('api-version');
        if (!version) return sendError(res, 400, 'MissingApiVersionParameter', 'An API version is required.');
        if (!['2022-09-01', '2025-04-01'].includes(version)) return sendError(res, 501, 'GlobalStackWhatIfNotImplemented', 'Unsupported preview API version.');
        if (armAuthorizer && !req.armCaller?.owner) return sendError(res, 403, 'AuthorizationFailed', 'Local preview requires owner access.');
        if (method === 'POST' && rawSegments.length === 9) {
          const origin = facadeOrigin(req);
          const result = await previews.start(resourceGroupDeploymentRoute, await readBody(req), req.armCaller, {
            host: req.headers.host, 'user-agent': req.headers['user-agent'], 'x-forwarded-proto': origin.split(':', 1)[0],
          });
          if (!result.id) return sendJson(res, result.status, result.body);
          return res.writeHead(202, {
            location: `${origin}${pathname}/${result.id}?api-version=${encodeURIComponent(version)}`, 'retry-after': '0',
          }).end();
        }
        if (method === 'GET' && rawSegments.length === 10) {
          const result = previews.read(resourceGroupDeploymentRoute, rawSegments[9], req.armCaller);
          if (!result) return sendError(res, 404, 'OperationNotFound', 'Preview not found.');
          return sendJsonPayload(res, 200, result.payload);
        }
      }
      if (resourceGroupDeploymentRoute && rawSegments.length === 9 && lowered[8] === 'validate' && method === 'POST') {
        if (!url.searchParams.get('api-version')) return sendError(res, 400, 'MissingApiVersionParameter', 'The api-version query parameter is required.');
        const body = await readBody(req);
        if (body?.properties?.onErrorDeployment && recoveryTarget(store, resourceGroupDeploymentRoute, body.properties)) {
          delete body.properties.onErrorDeployment;
        }
        const result = validateTemplate(req.armCaller, resourceGroupDeploymentRoute, body);
        return sendJson(res, result.status, result.body);
      }
      const operationRoute = subscriptionDeploymentRoute ?? resourceGroupDeploymentRoute;
      const operationOffset = subscriptionDeploymentRoute ? 6 : 8;
      const active = resourceGroupDeploymentRoute && queue.current(resourceGroupDeploymentRoute);
      if (operationRoute && method === 'POST' && rawSegments.length === operationOffset + 1 && lowered[operationOffset] === 'exporttemplate') {
        const { subscriptionId, resourceGroupName, deploymentName } = operationRoute;
        if (resourceGroupName && !store.getResourceGroup(subscriptionId, resourceGroupName)) {
          return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${resourceGroupName}' could not be found.`);
        }
        const template = !active && store.getDeploymentTemplate(operationRoute);
        if (!template) {
          if (!active && !store.getDeployment(operationRoute)) return sendError(res, 404, 'DeploymentNotFound', `Deployment '${deploymentName}' could not be found.`);
          return sendError(res, 404, 'DeploymentTemplateNotFound', 'No template was saved for this deployment.');
        }
        // Template fields must survive resource response filtering.
        setResponseReplacer(res, (key, value) => value);
        return sendJson(res, 200, { template });
      }
      if (active && rawSegments.length === 8) {
        if (method === 'GET') return sendJson(res, 200, active.record);
        if (method === 'DELETE') return sendError(res, 409, 'DeploymentActive', 'Cannot delete a queued deployment.');
      }
      if (operationRoute && method === 'POST' && rawSegments.length === operationOffset + 1 && lowered[operationOffset] === 'cancel') {
        if (resourceGroupDeploymentRoute) {
          if (!url.searchParams.get('api-version')) return sendError(res, 400, 'MissingApiVersionParameter', 'An API version is required.');
          if (!active) return store.getDeployment(operationRoute)
            ? sendError(res, 409, 'DeploymentCannotBeCancelled', 'The deployment is no longer active.')
            : sendError(res, 404, 'DeploymentNotFound', 'No such deployment.');
          active.cancel();
          res.writeHead(204);
          return res.end();
        }
        return sendError(res, 501, 'GlobalStackDeploymentNotImplemented', 'Local deployments run synchronously and cannot be cancelled.');
      }
      if (operationRoute && lowered[operationOffset] === 'operations' && method === 'GET'
        && [operationOffset + 1, operationOffset + 2].includes(rawSegments.length)) {
        if (!url.searchParams.get('api-version')) return sendError(res, 400, 'MissingApiVersionParameter', 'The api-version query parameter is required.');
        if (active) return rawSegments.length === operationOffset + 1
          ? sendJson(res, 200, { value: [] }) : sendError(res, 404, 'DeploymentOperationNotFound', 'No operation has started.');
        if (!store.getDeployment(operationRoute)) return sendError(res, 404, 'DeploymentNotFound', `Deployment '${operationRoute.deploymentName}' could not be found.`);
        if ([...url.searchParams.keys()].some(key => key !== 'api-version')) return sendError(res, 501, 'NotImplemented', 'Deployment operation query options are not implemented.');
        const records = store.listDeploymentOperations(operationRoute);
        const operationId = rawSegments[operationOffset + 1];
        if (!operationId) return sendJson(res, 200, { value: records });
        const record = records.find(item => item.operationId.toLowerCase() === operationId.toLowerCase());
        if (!record) return sendError(res, 404, 'DeploymentOperationNotFound', `Deployment operation '${operationId}' could not be found.`);
        return sendJson(res, 200, record);
      }
      const deleteRoute = subscriptionDeploymentRoute && segments(pathname).length === 6
        ? subscriptionDeploymentRoute
        : resourceGroupDeploymentRoute && segments(pathname).length === 8 ? resourceGroupDeploymentRoute : null;
      if (deleteRoute && method === 'DELETE') {
        const deployment = store.getDeployment(deleteRoute);
        if (!deployment) { res.writeHead(204); res.end(); return; }
        if (!['Succeeded', 'Failed', 'Canceled'].includes(deployment.properties?.provisioningState)) return sendError(res, 409, 'DeploymentActive', 'A nonterminal deployment cannot be removed from history.');
        // Removing history does not delete the resources created by the deployment.
        store.deleteDeployment(deleteRoute);
        return deletionAccepted(req, res, url, deleteRoute.subscriptionId);
      }
      if (resourceGroupDeploymentRoute && rawSegments.length === 8 && method === 'GET') {
        const deployment = store.getDeployment({
          subscriptionId: resourceGroupDeploymentRoute.subscriptionId,
          resourceGroupName: resourceGroupDeploymentRoute.resourceGroupName,
          deploymentName: resourceGroupDeploymentRoute.deploymentName,
        });
        if (!deployment) return sendError(res, 404, 'DeploymentNotFound', `Deployment '${resourceGroupDeploymentRoute.deploymentName}' could not be found.`);
        return sendJson(res, 200, deployment);
      }

      if (resourceGroupDeploymentRoute && rawSegments.length === 8 && method === 'PUT') {
        const body = await readBody(req);
        if (deploymentQueueMs) {
          if (queue.current(resourceGroupDeploymentRoute)) return sendError(res, 409, 'DeploymentActive', 'This deployment is queued.');
          const result = await queue.wait(resourceGroupDeploymentRoute, res, async () => {
            if (!armAuthorizer) return true;
            const target = armRequestAction(method, pathname);
            const caller = await armAuthorizer.caller(req);
            // A token that expired in the queue still names who asked, for the activity log.
            if (caller) req.armCaller = caller;
            return caller && target && armAuthorizer.allowed(caller, target.scope, target.action);
          });
          if (res.destroyed) return;
          if (result === 'denied') return sendError(res, 403, 'AuthorizationFailed', 'The caller can no longer start this deployment.');
          if (!result) return sendError(res, 409, 'DeploymentCanceled', 'The deployment was interrupted before its first write.');
        }
        const result = applyDeployment({
          caller: req.armCaller ?? null,
          origin: facadeOrigin(req),
          provisioningFault: req.provisioningFault,
          subscriptionId: resourceGroupDeploymentRoute.subscriptionId,
          resourceGroupName: resourceGroupDeploymentRoute.resourceGroupName,
          body: {
            ...body,
            name: resourceGroupDeploymentRoute.deploymentName,
          },
        });
        return sendDeployment(req, res, url, result);
      }

      const rgRoute = parseResourceGroupRoute(pathname);
      if (rgRoute?.resourceGroupName && rgRoute.rest.length === 1 && rgRoute.rest[0].toLowerCase() === 'resources' && method === 'GET') {
        if (!store.getResourceGroup(rgRoute.subscriptionId, rgRoute.resourceGroupName)) return sendError(res, 404, 'ResourceGroupNotFound', `Resource group ${rgRoute.resourceGroupName} was not found.`);
        // Do not silently return an unfiltered list for unsupported OData requests.
        const expand = (url.searchParams.get('$expand') ?? '').split(',').map(item => item.trim()).filter(Boolean);
        const top = url.searchParams.has('$top') ? Number(url.searchParams.get('$top')) : null;
        const skipToken = url.searchParams.get('$skiptoken');
        const offset = skipToken ? Number(Buffer.from(skipToken, 'base64url').toString()) : 0;
        if (top !== null && Number.isInteger(top) && top <= 0) return sendJson(res, 400, { error: { code: 'InvalidTopInQueryString', message: `The value '${top}' was provided for top; a value greater than zero must be provided.` } });
        const wanted = inventoryFilter(url.searchParams.get('$filter'));
        if (!wanted || expand.some(item => item !== 'provisioningState') || (top !== null && !Number.isInteger(top))
          || !(Number.isInteger(offset) && offset >= 0)) return sendError(res, 501, 'NotImplemented', 'Resource inventory query options are not implemented.');
        // The emulator omits these settings, namespace rules and implicit record sets from inventory.
        const unlisted = /^microsoft\.(servicebus|eventhub)\/namespaces\/networkrulesets$|^microsoft\.(servicebus|eventhub)\/namespaces\/authorizationrules$|^microsoft\.network\/privatednszones\/soa$|^microsoft\.web\/sites\/(config|basicpublishingcredentialspolicies)$/;
        const stored = store.listResources(rgRoute.subscriptionId, rgRoute.resourceGroupName)
          .filter(resource => !unlisted.test(resource.type.toLowerCase())
            && (wanted.resourcetype === undefined || resource.type.toLowerCase() === wanted.resourcetype)
            && (wanted.resourcegroup === undefined || rgRoute.resourceGroupName.toLowerCase() === wanted.resourcegroup)
            && (wanted.name === undefined || resource.name.toLowerCase() === wanted.name))
          .map(resource => resource.globalstack?.syntheticIngress ? resourceResponse(resource) : resource)
          .map(({ globalstack: _diagnostics, ...resource }) => (
          expand.length ? { ...resource, provisioningState: resource.properties?.provisioningState ?? 'Succeeded' } : resource));
        // Pages are cut from what the caller may read.
        const inventory = req.readableList?.({ value: stored }).body.value ?? stored;
        delete req.readableList;
        const end = top === null ? inventory.length : offset + top;
        const page = { value: inventory.slice(offset, end) };
        if (end < inventory.length) {
          const next = new URL(`${facadeOrigin(req)}${url.pathname}${url.search}`);
          next.searchParams.set('$skiptoken', Buffer.from(String(end)).toString('base64url'));
          page.nextLink = next.toString();
        }
        return sendJson(res, 200, page);
      }
      if (rgRoute && rgRoute.rest.length === 0) {
        if (!url.searchParams.get('api-version')) return missingApiVersion(res);
        // Capability diagnostics stay in the store, outside Azure resource responses.
        const publicGroup = ({ globalstack: _diagnostics, ...resourceGroup }) => resourceGroup;
        if (rgRoute.resourceGroupName && method === 'HEAD') {
          res.writeHead(store.getResourceGroup(rgRoute.subscriptionId, rgRoute.resourceGroupName) ? 204 : 404);
          res.end();
          return;
        }
        if (!rgRoute.resourceGroupName && method === 'GET') {
          return sendJson(res, 200, {
            value: store.listResourceGroups(rgRoute.subscriptionId).map(publicGroup),
          });
        }

        if (rgRoute.resourceGroupName && method === 'PUT') {
          const body = await readBody(req);
          const result = putResourceGroupWithPolicy(rgRoute.subscriptionId, rgRoute.resourceGroupName, body);
          if (result.error) return sendJson(res, result.error.status, result.error.body);
          return sendJson(res, result.created ? 201 : 200, publicGroup(result.resourceGroup));
        }

        if (rgRoute.resourceGroupName && method === 'PATCH') {
          const existing = store.getResourceGroup(rgRoute.subscriptionId, rgRoute.resourceGroupName);
          if (!existing) return sendError(res, 404, 'ResourceGroupNotFound', `Resource group ${rgRoute.resourceGroupName} was not found.`);
          const body = await readBody(req);
          // PATCH retains omitted fields and cannot relocate the resource group.
          const result = putResourceGroupWithPolicy(rgRoute.subscriptionId, rgRoute.resourceGroupName, { ...existing, ...body, location: existing.location });
          if (result.error) return sendJson(res, result.error.status, result.error.body);
          return sendJson(res, 200, publicGroup(result.resourceGroup));
        }

        if (rgRoute.resourceGroupName && method === 'GET') {
          const resourceGroup = store.getResourceGroup(rgRoute.subscriptionId, rgRoute.resourceGroupName);
          if (!resourceGroup) return sendError(res, 404, 'ResourceGroupNotFound', `Resource group ${rgRoute.resourceGroupName} was not found.`);
          return sendJson(res, 200, publicGroup(resourceGroup));
        }

        if (rgRoute.resourceGroupName && method === 'DELETE') {
          if (!store.getResourceGroup(rgRoute.subscriptionId, rgRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group ${rgRoute.resourceGroupName} was not found.`);
          }
          const removed = store.listResources(rgRoute.subscriptionId, rgRoute.resourceGroupName)
            .sort((left, right) => right.id.split('/').length - left.id.split('/').length);
          const externalEgress = rejectExternalEgressReferences(store, removed);
          if (externalEgress) return sendJson(res, externalEgress.status, externalEgress.body);
          store.deleteResourceGroup(rgRoute.subscriptionId, rgRoute.resourceGroupName);
          computePlane.forget(removed);
          containerGroupPlane.forget(removed);
          const byVault = new Map();
          for (const resource of removed) {
            collectVaultChild(byVault, resource);
            recordSoftDeletion(store, resource, byVault);
            releaseDatabricksManagedResourceGroup(store, resource);
          }
          if (typeof onResourceDelete === 'function') {
            // Remove runtime children before parents, as with individual resource deletion.
            for (const resource of removed) {
              await onResourceDelete({ providerRoute: providerRouteFromResourceId(resource.id), resourceType: resource.type, resource });
            }
          }
          // Azure 2025-04-01 completes a group deletion with 200 at the Location URL.
          const completion = url.searchParams.get('api-version') === '2025-04-01' ? 200 : 204;
          return deletionAccepted(req, res, url, rgRoute.subscriptionId, completion);
        }
      }

      const groupProvider = normalizeProviderRoute(parseProviderRoute(pathname));
      const subscriptionEvent = lowered[0] === 'subscriptions' && lowered.slice(2, 5).join('/') === 'providers/microsoft.eventgrid/eventsubscriptions'
        && rawSegments[5] && (rawSegments.length === 6 || rawSegments.length === 7 && lowered[6] === 'getfullurl')
        ? { subscriptionId: rawSegments[1], resourceGroupName: null, providerNamespace: 'Microsoft.EventGrid',
          scopeId: `/subscriptions/${rawSegments[1]}`, typePath: rawSegments.slice(4).join('/') } : null;
      const scopedEvent = groupProvider && scopedEventGridEventSubscriptionRoute(groupProvider);
      const eventRoute = subscriptionEvent ?? scopedEvent?.subscriptionRoute ??
        (groupProvider?.providerNamespace === 'Microsoft.EventGrid' && /^(?:systemTopics\/[^/]+\/)?eventSubscriptions\/[^/]+(?:\/getFullUrl)?$/i.test(groupProvider.typePath) ? groupProvider : null);
      if (eventRoute) {
        if (unregistered.has('microsoft.eventgrid')) return sendError(res, 409, 'MissingSubscriptionRegistration', 'The subscription is not registered for Event Grid.');
        const action = /\/getFullUrl$/i.test(eventRoute.typePath) && eventRoute.typePath.split('/').length % 2 === 1;
        if (action && method !== 'POST') return sendError(res, 405, 'MethodNotAllowed', 'Use POST to request the full address.');
        const typePath = action ? eventRoute.typePath.slice(0, -'/getFullUrl'.length) : eventRoute.typePath;
        const typeName = typePath.split('/').filter((_, index) => index % 2 === 0).join('/');
        const apiVersion = url.searchParams.get('api-version');
        if (!apiVersion) return missingApiVersion(res);
        const metadata = azureResourceType('Microsoft.EventGrid', typeName);
        const overlay = providerCatalog?.[`microsoft.eventgrid/${typeName.toLowerCase()}`];
        const type = overlay ? { ...metadata, ...overlay, historical: true } : metadata;
        if (!acceptsApiVersion(type, apiVersion)) {
          if (method === 'PUT' && !action && typeName.toLowerCase() === 'eventsubscriptions'
              && !subscriptionEvent && !scopedEvent) {
            const error = unsupportedResourceTypeVersion(type, apiVersion);
            return sendJson(res, error.status, error.body);
          }
          return sendError(res, 400, 'NoRegisteredProviderFound', 'The Event Grid API version is unsupported.');
        }
        if (eventRoute.resourceGroupName && !store.getResourceGroup(eventRoute.subscriptionId, eventRoute.resourceGroupName)) {
          return sendError(res, 404, 'ResourceGroupNotFound', 'The resource group was not found.');
        }
        const parent = scopedEvent && store.getResource(scopedEvent.scopeRoute);
        if (scopedEvent && !parent) return sendError(res, 404, 'ResourceNotFound', 'The event subscription scope was not found.');
        const route = { ...eventRoute, typePath, ...(parent && { scopeId: parent.id }) };
        if (action) {
          const result = store.listResourceAction(route, 'getfullurl');
          if (!result) return sendError(res, 404, 'ResourceNotFound', 'The event subscription was not found.');
          if (Object.hasOwn(result, 'noFullUrl')) return sendError(res, 400, 'InvalidRequest', 'Only a webhook destination has a full address.');
          return sendJson(res, 200, result, { 'cache-control': 'no-store' });
        }
        if (subscriptionEvent || scopedEvent) {
          const resource = store.getResource(route);
          if (method === 'GET') return resource ? sendJson(res, 200, resource) : sendError(res, 404, 'ResourceNotFound', 'The event subscription was not found.');
          if (method === 'PUT') {
            const outcome = putProviderResource({ providerRoute: route, apiVersion, body: await readBody(req), caller: req.armCaller });
            return sendJson(res, outcome.status, outcome.body);
          }
          if (method === 'DELETE') {
            if (!store.deleteResource(route)) return sendError(res, 404, 'ResourceNotFound', 'The event subscription was not found.');
            onResourceDelete?.({ store, providerRoute: route, resourceType: resource.type, resource });
            return sendJson(res, 200);
          }
        }
      }
      const providerRoute = groupProvider;
      if (providerRoute && providerRoute.typePath) {
        const apiVersion = url.searchParams.get('api-version');
        const resourceType = `${providerRoute.providerNamespace}/${providerRoute.typePath.split('/').filter((_, index) => index % 2 === 0).join('/')}`;
        const productApiLinkedApiRoute = apiManagementProductApiLinkedApiRoute(providerRoute);
        const webAppConfig = synthesizeWebAppConfig({ providerRoute, apiVersion, store });
        const capability = capabilityForResourceType(resourceType);

        if (!apiVersion) return missingApiVersion(res);

        if (unregistered.has(providerRoute.providerNamespace.toLowerCase())) {
          return sendError(res, 409, 'MissingSubscriptionRegistration',
            `The subscription is not registered to use namespace '${providerRoute.providerNamespace}'. See https://aka.ms/rps-not-found for how to register subscriptions.`);
        }
        if (isRegistryChild(resourceType) && isCollectionRoute(providerRoute) && method !== 'GET') {
          return sendError(res, 405, 'MethodNotAllowed', 'Specify a registry webhook or replication.');
        }
        if (resourceType === 'Microsoft.Cdn/profiles/originGroups' && method === 'PUT'
            && !store.getResource({ ...providerRoute, typePath: providerRoute.typePath.split('/').slice(0, 2).join('/') })) {
          return sendError(res, 404, 'ParentResourceNotFound', 'The CDN profile was not found.');
        }
        if (method === 'POST' && [immutabilityPolicy + '/lock', immutabilityPolicy + '/extend'].includes(resourceType)) {
          const body = await readBody(req);
          const route = { ...providerRoute, typePath: providerRoute.typePath.slice(0, providerRoute.typePath.lastIndexOf('/')) };
          const result = putProviderResource({ providerRoute: route, apiVersion, body, caller: req.armCaller,
            policyAction: resourceType.split('/').at(-1), ifMatch: req.headers['if-match'] });
          return sendJson(res, result.status, result.body);
        }
        const dataFactoryResult = await handleDataFactoryRequest({ method, providerRoute, url, readBody: () => readBody(req), store,
          runner: dataFactoryRunner, putProviderResource: ({ providerRoute: route, body }) => putProviderResource({ providerRoute: route, apiVersion, body }) });
        if (dataFactoryResult) return sendJson(res, dataFactoryResult.status, dataFactoryResult.body);

        const envelope = method === 'PUT' && ['Microsoft.Cdn/profiles', 'Microsoft.Cdn/profiles/securityPolicies', 'Microsoft.Insights/diagnosticSettings'].includes(resourceType) ? await readBody(req) : {};
        // Azure checks Front Door profile regions right after deserializing the body, before the API version.
        const tagsDeserialize = envelope?.tags == null || (typeof envelope.tags === 'object' && !Array.isArray(envelope.tags));
        if (resourceType === 'Microsoft.Cdn/profiles' && method === 'PUT' && tagsDeserialize && /^[A-Za-z0-9 (),]+$/.test(envelope?.location ?? '')
          && !cdnProfileLocations.includes(envelope.location.toLowerCase().replaceAll(' ', ''))) {
          return sendError(res, 400, 'LocationNotAvailableForResourceType', `The provided location '${envelope.location}' is not available for resource type 'Microsoft.Cdn/profiles'. List of available regions for the resource type is '${cdnProfileLocations.join(',')}'.`);
        }
        // Invalid linked IDs and missing storage parents are rejected before version negotiation.
        if (resourceType === 'Microsoft.Cdn/profiles/securityPolicies' && method === 'PUT') {
          const linkedId = envelope?.properties?.parameters?.wafPolicy?.id;
          if (linkedId && !/^\/(subscriptions|providers)\//i.test(linkedId)) {
            return sendError(res, 400, 'LinkedInvalidPropertyId', `Property id '${linkedId}' at path 'properties.parameters.wafPolicy.id' is invalid. Expect fully qualified resource Id that start with '/subscriptions/{subscriptionId}' or '/providers/{resourceProviderNamespace}/'.`);
          }
        }
        const vaultName = method === 'PUT' && resourceType === 'Microsoft.KeyVault/vaults' && providerRoute.typePath.split('/')[1]?.toLowerCase();
        if (vaultName) store.expireDeleted(store.deletedVaults, vaultName);
        const beforeRead = vaultName && store.deletedVaults.get(vaultName);
        const metadataError = validateAgainstProviderMetadata({ method, providerRoute, apiVersion, providerCatalog,
          groupLocation: store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)?.location, findResource: route => store.getResource(route),
          body: method === 'PUT' && providerRoute.typePath.split('/').length === 2 ? await readBody(req) : null });
        if (metadataError) return sendJson(res, metadataError.status, metadataError.body);
        if (providerRoute.providerNamespace.toLowerCase() === 'microsoft.insights' && /^components\/[^/]+\/currentbillingfeatures$/i.test(providerRoute.typePath)
            && (method === 'GET' || method === 'PUT')) {
          const body = method === 'PUT' ? await readBody(req) : {};
          const component = store.resources.get('/' + rawSegments.slice(0, -1).join('/').toLowerCase());
          if (!component) return sendError(res, 404, 'ResourceNotFound', 'The component was not found.');
          const current = component.globalstack.billingFeatures ?? { CurrentBillingFeatures: ['Basic'],
            DataVolumeCap: { Cap: 100, StopSendNotificationWhenHitThreshold: false, StopSendNotificationWhenHitCap: false } };
          if (method === 'GET') return sendJson(res, 200, current);
          const invalid = () => sendError(res, 400, 'BadRequest', 'Invalid component billing features.');
          const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
          if (!object(body) || ('DataVolumeCap' in body && !object(body.DataVolumeCap))) return invalid();
          const billingFeatures = { ...current, ...body, DataVolumeCap: { ...current.DataVolumeCap, ...body.DataVolumeCap } };
          const { CurrentBillingFeatures: features, DataVolumeCap: cap } = billingFeatures;
          if (Object.keys(body).some(key => !Object.hasOwn(current, key))
              || Object.keys(cap).some(key => !['Cap', 'WarningThreshold', 'StopSendNotificationWhenHitThreshold', 'StopSendNotificationWhenHitCap'].includes(key))) {
            return sendError(res, 501, 'GlobalStackUnsupportedBillingFeatures', 'Unsupported component billing field.');
          }
          if (!Array.isArray(features) || features.some(value => typeof value !== 'string') || !Number.isFinite(cap.Cap)
              || ('WarningThreshold' in cap && (!Number.isFinite(cap.WarningThreshold) || cap.WarningThreshold < 0 || cap.WarningThreshold > 100))
              || typeof cap.StopSendNotificationWhenHitThreshold !== 'boolean' || typeof cap.StopSendNotificationWhenHitCap !== 'boolean') return invalid();
          store.change(component, { globalstack: { ...component.globalstack, billingFeatures } });
          return sendJson(res, 200, billingFeatures);
        }
        const setting = databaseSetting(providerRoute);
        if (setting) {
          const body = method === 'PUT' || (method === 'PATCH' && databaseSettings[setting].patch) ? await readBody(req) : undefined;
          const result = databaseSettingRequest(providerRoute, setting, method, body, apiVersion);
          return sendJson(res, result.status, result.body);
        }
        if (sqlAudit[resourceType] && !['GET', 'PUT'].includes(method)) {
          return sendError(res, 405, 'MethodNotAllowed', 'SQL audit settings support GET and PUT.');
        }
        if (resourceType === 'Microsoft.Sql/servers/connectionPolicies' && !['GET', 'PUT'].includes(method)) {
          return sendError(res, 405, 'MethodNotAllowed', 'Connection policies support GET and PUT.');
        }
        if (diagnostics && method === 'PUT' && resourceType === 'Microsoft.Storage/storageAccounts') {
          const unknown = unknownStorageProperties(apiVersion, (await readBody(req))?.properties);
          if (unknown.length) res.setHeader('x-globalstack-unknown-property-indexes', unknown.join(','));
        }
        if (method === 'GET' && providerRoute.providerNamespace.toLowerCase() === 'microsoft.keyvault') {
          const error = missingVaultForRead(store, providerRoute, apiVersion);
          if (error) return sendError(res, 404, error.code, error.message);
        }
        if (isStaticSiteType(resourceType)
          && await handleStaticSiteRequest({ req, res, store, providerRoute, method, apiVersion, onResourcePut, onResourceDelete }) !== false) return;

        if (method === 'PATCH' && !isCollectionRoute(providerRoute) && [
          'Microsoft.Network/virtualNetworks', 'Microsoft.Network/networkInterfaces', 'Microsoft.Network/loadBalancers',
          'Microsoft.Network/publicIPAddresses', 'Microsoft.Network/natGateways', 'Microsoft.Network/privateEndpoints',
          'Microsoft.Network/applicationGateways', 'Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies',
          'Microsoft.Network/virtualNetworkGateways',
        ].includes(resourceType)) {
          const body = await readBody(req);
          const existing = store.resources.get(operationId({ kind: 'resource', providerRoute }).toLowerCase());
          if (!existing && resourceType === 'Microsoft.Network/virtualNetworkGateways') {
            const missing = azureNotFoundFor({ method: 'GET', resourceType, providerRoute, store });
            return sendError(res, missing.status, missing.code, missing.message);
          }
          if (body?.properties !== undefined) return sendError(res, 400, 'OnlyTagsSupportedForPatch', 'PATCH request content includes properties property. Only tags property is currently supported.');
          if (body?.tags === null) body.tags = {};
          if (!body?.tags || typeof body.tags !== 'object' || Array.isArray(body.tags) || Object.keys(body).length !== 1
            || Object.values(body.tags).some(value => typeof value !== 'string')) {
            return sendError(res, 400, 'InvalidRequestFormat', 'Expected only tags with string values.');
          }
          if (!existing) return sendError(res, 404, 'ResourceNotFound', 'The network resource was not found.');
          const result = putProviderResource({ providerRoute: routeAsStored(providerRoute, existing), apiVersion, body, policyBase: withNatGatewaySubnets(store, store.linked()(structuredClone(existing))) });
          if (result.status !== 200) return sendJson(res, result.status, result.body);
          return sendJson(res, 200, withNatGatewaySubnets(store, storedResource(existing.id)));
        }
        if (computePlane.owns(resourceType)) {
          return await computePlane.handle({ req, res, method, providerRoute, apiVersion, url,
            onPut: event => onResourcePut?.({ store, capability, ...event }),
            onDelete: event => onResourceDelete?.({ store, ...event }) });
        }
        if (networkSecurityPlane.owns(resourceType)) {
          return await networkSecurityPlane.handle({ req, res, method, providerRoute, apiVersion,
            write: (body, tagUpdate) => {
              const stored = tagUpdate && store.resources.get(operationId({ kind: 'resource', providerRoute }).toLowerCase());
              return putProviderResource({ providerRoute: stored ? routeAsStored(providerRoute, stored) : providerRoute, apiVersion, body, tagUpdate });
            },
            onDelete: event => onResourceDelete?.({ store, ...event }) });
        }

        if (containerGroupPlane.owns(resourceType)) {
          return await containerGroupPlane.handle({ req, res, method, providerRoute, apiVersion, url,
            write: body => putProviderResource({ providerRoute, apiVersion, body }),
            onDelete: event => onResourceDelete?.({ store, ...event }) });
        }

        // Diagnostic settings are extension resources attached to a supported resource scope.
        if (resourceType === 'Microsoft.Insights/diagnosticSettings') {
          if (method === 'PUT') {
            if (!envelope?.properties) return sendError(res, 400, 'BadRequest', "Missing 'properties'");
            if ((envelope.tags != null && (typeof envelope.tags !== 'object' || Array.isArray(envelope.tags)))
              || (envelope.properties.logs != null && !Array.isArray(envelope.properties.logs))) {
              return sendError(res, 400, 'UnsupportedRequestContent', 'Request content is not well formed or supported.');
            }
          }
          return sendError(res, 400, 'ResourceTypeNotSupported', "The resource type '/' does not support diagnostic settings.");
        }
        const publishProfile = sitePublishProfile({ store, providerRoute, method });
        if (publishProfile?.xml) { res.writeHead(200, { 'content-type': 'application/xml' }); return res.end(publishProfile.xml); }
        if (publishProfile) return sendJson(res, publishProfile.status, publishProfile.body);
        let webAppResult = await handleWebAppArm({ store, providerRoute, method, readBody: () => readBody(req), apiVersion,
          onResourcePut, onResourceDelete, appServiceRouter, evaluate: write => policyGate({ ...write, apiVersion }) })
          ?? await handleSiteSettingsArm({ store, providerRoute, method, readBody: () => readBody(req), apiVersion });
        if (webAppResult?.refused) webAppResult = maskRefused(webAppResult.refused);
        if (webAppResult) {
          if (webAppResult.body === undefined) { res.writeHead(webAppResult.status, { 'content-length': 0 }); return res.end(); }
          return sendJson(res, webAppResult.status, webAppResult.body);
        }
        const settingsSiteRoute = webApplicationSettingsListRoute(providerRoute);
        if (settingsSiteRoute) {
          if (method !== 'POST') return sendError(res, 405, 'MethodNotAllowed', 'Application settings listing supports POST.');
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const site = store.getResource(settingsSiteRoute);
          if (!site) return sendError(res, 404, 'ResourceNotFound', `The Resource '${settingsSiteRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          const dictionary = webApplicationSettingsDictionary(site);
          if (!dictionary) return sendError(res, 501, 'GlobalStackApplicationSettingsNotImplemented', 'Stored application settings are outside the supported string dictionary shape.');
          return sendJson(res, 200, dictionary);
        }

        if (method === 'POST' && providerRoute.providerNamespace === 'Microsoft.App'
          && /^(containerApps|jobs)\/[^/]+\/listSecrets$/i.test(providerRoute.typePath)) {
          const app = store.getResource({ ...providerRoute, typePath: providerRoute.typePath.replace(/\/listSecrets$/i, '') });
          if (!app) return sendError(res, 404, 'ResourceNotFound', 'The app or job was not found.');
          return sendJson(res, 200, { value: store.appSecrets.get(app.id.toLowerCase()) ?? [] });
        }

        if (method === 'POST' && providerRoute.providerNamespace === 'Microsoft.App'
          && /^managedEnvironments\/[^/]+\/daprComponents\/[^/]+\/listSecrets$/i.test(providerRoute.typePath)) {
          const component = store.getResource({ ...providerRoute, typePath: providerRoute.typePath.replace(/\/listSecrets$/i, '') });
          if (!component) return sendError(res, 404, 'ResourceNotFound', 'The Dapr component was not found.');
          return sendJson(res, 200, { value: store.daprSecrets.get(component.id.toLowerCase()) ?? [] });
        }

        const apimSecrets = providerRoute.providerNamespace === 'Microsoft.ApiManagement'
          && /^service\/[^/]+\/subscriptions\/[^/]+\/listSecrets$/i.test(providerRoute.typePath);
        if (apimSecrets && method === 'POST') {
          const subscriptionRoute = { ...providerRoute, typePath: providerRoute.typePath.replace(/\/listSecrets$/i, '') };
          const subscription = store.getResource(subscriptionRoute);
          if (!subscription) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${subscriptionRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          return sendJson(res, 200, apimSubscriptionKeys(subscription.id, subscription.properties));
        }

        // Function app lifecycle actions. Stop removes the running workload, start provisions it again and
        // restart does both; the resource and its settings are unchanged.
        const siteAction = providerRoute.providerNamespace === 'Microsoft.Web' && /^sites\/([^/]+)\/(restart|stop|start)$/i.exec(providerRoute.typePath);
        if (siteAction && method === 'POST') {
          const siteRoute = { ...providerRoute, typePath: `sites/${siteAction[1]}` };
          // The stored resource, not the read view: reads recompute state and drop write-only settings.
          const site = store.resources.get(`/subscriptions/${siteRoute.subscriptionId}/resourceGroups/${siteRoute.resourceGroupName}/providers/Microsoft.Web/sites/${siteAction[1]}`.toLowerCase());
          if (!site || site.type !== 'Microsoft.Web/sites') {
            return sendError(res, 404, 'ResourceNotFound', `The Resource 'Microsoft.Web/sites/${siteAction[1]}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          const action = siteAction[2].toLowerCase(), running = site.properties?.state !== 'Stopped';
          if (action !== 'start' && running && typeof onResourceDelete === 'function') await onResourceDelete({ providerRoute: siteRoute, resourceType: site.type, resource: site });
          site.properties = { ...site.properties, state: action === 'stop' ? 'Stopped' : 'Running' };
          store.touch(site);
          if ((action === 'restart' || (action === 'start' && !running)) && typeof onResourcePut === 'function') {
            onResourcePut({ store, providerRoute: siteRoute, resourceType: site.type, body: site, apiVersion: url.searchParams.get('api-version'), resource: site });
          }
          res.writeHead(200, { 'content-length': 0 }); return res.end();
        }

        if (method === 'GET' && resourceType === 'Microsoft.App/managedEnvironments/containerApps' && isCollectionRoute(providerRoute)) {
          const environment = store.getResource(nearestCapabilityParentRoute(providerRoute));
          if (!environment) return sendError(res, 404, 'ManagedEnvironmentNotFound', 'The environment was not found.');
          return sendJson(res, 200, { value: environmentApps(environment) });
        }

        // Azure resolves the app before routing these reads, including replica reads under a revision.
        if (method === 'GET' && ['2024-03-01', '2025-01-01'].includes(apiVersion)
          && /^Microsoft[.]App\/containerApps\/(authConfigs|sourcecontrols|revisions(?:\/replicas)?)$/i.test(resourceType)) {
          const { subscriptionId, resourceGroupName, typePath } = providerRoute;
          if (!store.getResourceGroup(subscriptionId, resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${resourceGroupName}' could not be found.`);
          }
          const appPath = typePath.split('/').slice(0, 2).join('/');
          if (!store.hasResource({ ...providerRoute, typePath: appPath })) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource 'Microsoft.App/${appPath}' under resource group '${resourceGroupName}' was not found.`);
          }
        }

        // Container app stop and start remove and provision the running replicas; runningStatus follows.
        const appAction = providerRoute.providerNamespace === 'Microsoft.App' && /^containerApps\/([^/]+)\/(stop|start)$/i.exec(providerRoute.typePath);
        if (appAction && method === 'POST') {
          const appRoute = { ...providerRoute, typePath: `containerApps/${appAction[1]}` };
          const app = store.resources.get(`/subscriptions/${appRoute.subscriptionId}/resourceGroups/${appRoute.resourceGroupName}/providers/Microsoft.App/containerApps/${appAction[1]}`.toLowerCase());
          if (!app || app.type !== 'Microsoft.App/containerApps') {
            return sendError(res, 404, 'ResourceNotFound', `The Resource 'Microsoft.App/containerApps/${appAction[1]}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          const action = appAction[2].toLowerCase(), running = app.properties?.runningStatus !== 'Stopped';
          if (action === 'stop' && running && typeof onResourceDelete === 'function') await onResourceDelete({ providerRoute: appRoute, resourceType: app.type, resource: app });
          app.properties = { ...app.properties, runningStatus: action === 'stop' ? 'Stopped' : 'Running' };
          store.touch(app);
          if (action === 'start' && !running && typeof onResourcePut === 'function') {
            onResourcePut({ store, providerRoute: appRoute, resourceType: app.type, body: app, apiVersion: url.searchParams.get('api-version'), resource: app });
          }
          res.writeHead(200, { 'content-length': 0 }); return res.end();
        }

        if (onRedisKeyChange && method === 'POST' && resourceType.toLowerCase() === 'microsoft.cache/redis/regeneratekey' && isCollectionRoute(providerRoute)) {
          const { keyType } = await readBody(req) ?? {};
          if (!['Primary', 'Secondary'].includes(keyType)) return sendError(res, 400, 'InvalidKeyType', 'Use Primary or Secondary.');
          const resource = store.getResource({ ...providerRoute, typePath: providerRoute.typePath.slice(0, -'/regenerateKey'.length) });
          if (!resource) return sendError(res, 404, 'ResourceNotFound', 'The resource was not found.');
          const keys = store.regenerateRedisKey(resource, keyType);
          onRedisKeyChange();
          return sendJson(res, 200, keys);
        }

        if (method === 'POST' && ['microsoft.cache/redis/listkeys', 'microsoft.appconfiguration/configurationstores/listkeys',
          'microsoft.devices/iothubs/listkeys'].includes(resourceType.toLowerCase()) && isCollectionRoute(providerRoute)) {
          const resource = store.getResource({ ...providerRoute, typePath: providerRoute.typePath.slice(0, -'/listKeys'.length) });
          if (!resource) return sendError(res, 404, 'ResourceNotFound', 'The resource was not found.');
          return sendJson(res, 200, store.listServiceKeys(resource));
        }
        const eventGridListKeysRoute = eventGridTopicListKeysRoute(providerRoute);
        if (eventGridListKeysRoute && method === 'POST') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const keys = store.listEventGridTopicKeys(eventGridListKeysRoute);
          if (!keys) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${eventGridListKeysRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          return sendJson(res, 200, keys);
        }

        const searchKeys = searchServiceKeyRoute(providerRoute);
        if (searchKeys) {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          if (!store.searchService(searchKeys.route)) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${searchKeys.route.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          const { action, argument } = searchKeys;
          const expected = action === 'deletequerykey' ? 'DELETE' : action === 'listquerykeys' ? ['GET', 'POST'] : 'POST';
          if (![expected].flat().includes(method)) return sendError(res, 405, 'MethodNotAllowed', `The ${method} method is not supported for this Search key operation.`);
          if (action === 'listadminkeys') return sendJson(res, 200, store.listSearchAdminKeys(searchKeys.route));
          if (action === 'regenerateadminkey') {
            if (!['primary', 'secondary'].includes(String(argument).toLowerCase())) return sendError(res, 400, 'InvalidRequestParameter', "The key kind must be 'primary' or 'secondary'.");
            return sendJson(res, 200, store.regenerateSearchAdminKey(searchKeys.route, String(argument).toLowerCase()));
          }
          if (action === 'listquerykeys') return sendJson(res, 200, { value: store.listSearchQueryKeys(searchKeys.route), nextLink: null });
          if (action === 'createquerykey') return sendJson(res, 200, store.createSearchQueryKey(searchKeys.route, argument));
          if (!store.deleteSearchQueryKey(searchKeys.route, argument)) return sendError(res, 404, 'NotFound', 'The query key was not found.');
          res.writeHead(204); return res.end();
        }

        const cognitiveListKeysRoute = cognitiveServicesAccountListKeysRoute(providerRoute);
        if (cognitiveListKeysRoute && method === 'POST') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const keys = store.listCognitiveServicesAccountKeys(cognitiveListKeysRoute);
          if (!keys) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${cognitiveListKeysRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          // Azure refuses to list keys while local auth is disabled (400 captured 2026-11-20).
          if (keys.localAuthDisabled) return sendError(res, 400, 'BadRequest', 'Failed to list key. disableLocalAuth is set to be true');
          return sendJson(res, 200, keys);
        }

        const webhookAction = method === 'POST' && providerRoute.providerNamespace === 'Microsoft.ContainerRegistry'
          && /^(registries\/[^/]+\/webhooks\/[^/]+)\/(ping|getCallbackConfig|listEvents)$/i.exec(providerRoute.typePath);
        if (webhookAction) {
          const webhook = store.getResource({ ...providerRoute, typePath: webhookAction[1] }), key = webhook?.id.toLowerCase();
          const config = store.registryWebhooks.get(key), events = store.registryWebhookEvents.get(key) ?? [];
          if (!webhook || !config) return sendError(res, 404, 'ParentResourceNotFound', 'The webhook was not found.');
          const action = webhookAction[2].toLowerCase();
          if (action === 'getcallbackconfig') return sendJson(res, 200, config);
          if (action === 'listevents') return sendJson(res, 200, { value: events });
          // Nothing is sent. The event leaves out the callback address.
          const content = { id: randomUUID(), timestamp: store.nowIso(), action: 'ping' };
          const headers = { 'User-Agent': 'AzureContainerRegistry/1.0', 'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': String(Buffer.byteLength(JSON.stringify(content))) };
          store.registryWebhookEvents.set(key, [{ eventRequestMessage: { content, headers, method: 'POST', version: '1.1' } }, ...events].slice(0, 100));
          return sendJson(res, 200, { id: content.id });
        }
        const listAction = resourceListActionRoute(providerRoute);
        if (listAction && (method === 'POST' || (method === 'GET' && listAction.action === 'readonlykeys'))) {
          if (providerRoute.resourceGroupName && !store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const result = store.listResourceAction(listAction.route, listAction.action);
          if (!result) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${listAction.route.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          if (result.adminUserDisabled) {
            return sendError(res, 400, 'UnAuthorizedForCredentialOperations', `Cannot perform credential operations for ${store.getResource(listAction.route).id} as admin user is disabled. Kindly enable admin user as per docs: https://docs.microsoft.com/en-us/azure/container-registry/container-registry-authentication#admin-account`);
          }
          return sendJson(res, 200, result);
        }

        const storageListKeysRoute = storageAccountListKeysRoute(providerRoute);
        if (storageListKeysRoute && method === 'POST') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const keys = store.listStorageAccountKeys(storageListKeysRoute);
          if (!keys) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${storageListKeysRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          return sendJson(res, 200, keys);
        }

        const storageListSas = storageAccountListSasRoute(providerRoute);
        if (storageListSas && method === 'POST') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const account = store.getResource(storageListSas.route);
          if (!account) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${storageListSas.route.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          const body = await readBody(req);
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendError(res, 400, 'InvalidRequestBody', 'The request requires a JSON object.');
          }
          const sas = issueSas({ service: storageListSas.service, accountName: account.name,
            accountKey: store.listStorageAccountKeys(storageListSas.route).keys[0].value, body });
          return sendJson(res, sas.status, sas.body);
        }

        const monitorParent = method === 'GET' && monitorParentReadRoute(providerRoute, resourceType, apiVersion);
        if (monitorParent) {
          const { subscriptionId, resourceGroupName, providerNamespace, typePath } = monitorParent;
          if (!store.getResourceGroup(subscriptionId, resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${resourceGroupName}' could not be found.`);
          }
          if (!store.hasResource(monitorParent)) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${providerNamespace}/${typePath}' under resource group '${resourceGroupName}' was not found.`);
          }
        }

        if (method === 'GET' && apiVersion === '2023-09-01' && resourceType.toLowerCase() === 'microsoft.operationalinsights/deletedworkspaces'
          && isCollectionRoute(providerRoute) && store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) return sendJson(res, 200, { value: [] });

        const workspaceSharedKeysRoute = operationalInsightsWorkspaceSharedKeysRoute(providerRoute);
        if (workspaceSharedKeysRoute && method === 'POST') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const keys = store.listOperationalInsightsWorkspaceSharedKeys(workspaceSharedKeysRoute);
          if (!keys) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${workspaceSharedKeysRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          return sendJson(res, 200, keys);
        }

        if (method === 'POST' && providerRoute.providerNamespace === 'Microsoft.ServiceBus'
          && /^namespaces\/[^/]+\/(queues|topics)\/[^/]+\/authorizationRules\/[^/]+\/listKeys$/i.test(providerRoute.typePath)) {
          const rule = store.getResource({ ...providerRoute, typePath: providerRoute.typePath.slice(0, -'/listKeys'.length) });
          if (!rule) return sendError(res, 404, 'ResourceNotFound', 'Service Bus authorization rule not found.');
          return sendJson(res, 200, listKeysResultForResourceId(rule.id));
        }
        const serviceBusListKeysRoute = serviceBusNamespaceAuthorizationRuleListKeysRoute(providerRoute);
        if (serviceBusListKeysRoute && method === 'POST') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          if (!store.getResource(serviceBusListKeysRoute.namespaceRoute)) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${serviceBusListKeysRoute.namespaceRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          if (!store.getResource(serviceBusListKeysRoute.authorizationRuleRoute)) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${serviceBusListKeysRoute.authorizationRuleRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          const keys = store.listServiceBusNamespaceKeys(
            serviceBusListKeysRoute.namespaceRoute,
            serviceBusListKeysRoute.authorizationRuleName,
          );
          if (!keys) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${serviceBusListKeysRoute.namespaceRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          return sendJson(res, 200, keys);
        }

        const scopedDiagnosticRoute = scopedDiagnosticSettingsRoute(providerRoute);
        if (scopedDiagnosticRoute) {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const scopeResource = store.getResource(scopedDiagnosticRoute.scopeRoute);
          if (!scopeResource) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${scopedDiagnosticRoute.scopeRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          if (scopedDiagnosticRoute.collection) {
            if (method !== 'GET') return sendError(res, 405, 'MethodNotAllowed', 'Only GET is supported on the collection.');
            const prefix = `${scopeResource.id}/providers/Microsoft.Insights/diagnosticSettings/`.toLowerCase();
            const value = [...store.resources.values()].filter(item => item.id.toLowerCase().startsWith(prefix)
              && item.type.toLowerCase() === 'microsoft.insights/diagnosticsettings');
            return sendJson(res, 200, { value });
          }
          const scopedDiagnosticIdentity = {
            ...scopedDiagnosticRoute.diagnosticRoute,
            scopeId: scopeResource.id,
          };
          const capability = exactCapabilityForResourceType('Microsoft.Insights/diagnosticSettings');
          if (method === 'PUT') {
            const body = await readBody(req);
            const validation = capturedProviderValidation({
              method,
              resourceType: 'Microsoft.Insights/diagnosticSettings',
              body,
              providerRoute: scopedDiagnosticIdentity,
            });
            if (validation) return sendJson(res, validation.status, validation.body);
            const { resource } = store.putResource({
              ...scopedDiagnosticIdentity,
              body: {
                ...body,
                properties: {
                  ...(body.properties ?? {}),
                  scope: scopeResource.id,
                },
              },
              apiVersion,
              capability,
            });
            if (typeof onResourcePut === 'function') {
              onResourcePut({
                store,
                providerRoute: scopedDiagnosticIdentity,
                resourceType: 'Microsoft.Insights/diagnosticSettings',
                body,
                apiVersion,
                capability,
                resource,
              });
            }
            return sendJson(res, 200, resource);
          }
          if (method === 'GET') {
            const resource = store.getResource(scopedDiagnosticIdentity);
            if (!resource) {
              return sendError(res, 404, 'ResourceNotFound', `The Resource '${scopedDiagnosticRoute.diagnosticRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
            }
            return sendJson(res, 200, resource);
          }
          if (method === 'DELETE') {
            const resource = store.getResource(scopedDiagnosticIdentity);
            const existed = store.deleteResource(scopedDiagnosticIdentity);
            if (!existed) {
              return sendError(res, 404, 'ResourceNotFound', `The Resource '${scopedDiagnosticRoute.diagnosticRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
            }
            if (typeof onResourceDelete === 'function') {
              onResourceDelete({
                providerRoute: scopedDiagnosticIdentity,
                resourceType: 'Microsoft.Insights/diagnosticSettings',
                resource,
              });
            }
            return sendJson(res, 200);
          }
        }

        const assignmentCollection = method === 'GET' && /^(\/subscriptions\/.+)\/providers\/Microsoft\.Authorization\/roleAssignments\/?$/i.exec(decodeURIComponent(pathname));
        if (assignmentCollection) return sendRoleAssignments(res, assignmentCollection[1], url);
        const scopedAssignment = scopedRoleAssignmentRoute(providerRoute);
        if (scopedAssignment) {
          const parent = store.getResource(scopedAssignment.scopeRoute) ?? searchRouter?.resolveIndexScope(scopedAssignment.scopeRoute);
          if (!parent) return sendError(res, 404, 'ResourceNotFound', 'The role assignment scope does not exist.');
          return await handleScopedRoleAssignment(req, res, method, { ...scopedAssignment.assignmentRoute, scopeId: parent.id }, apiVersion);
        }

        const webHostKeysRoute = webHostListKeysRoute(providerRoute);
        if (webHostKeysRoute && method === 'POST') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const site = store.getResource(webHostKeysRoute);
          if (!site) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${webHostKeysRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          if (functionsRouter?.requiresNativeWorker(site.id)) {
            const result = await functionsRouter.readNativeHostKeys(site.id);
            return sendJson(res, result.status, result.body, { 'cache-control': 'no-store' });
          }
          return sendJson(res, 200, {
            masterKey: deterministicHostKey(site.name, 'master'),
            functionKeys: {
              default: deterministicHostKey(site.name, 'function-default'),
            },
            systemKeys: {},
          });
        }

        const webFunctionKeysRoute = webFunctionListKeysRoute(providerRoute);
        if (webFunctionKeysRoute && method === 'POST') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const app = store.getResource(webFunctionKeysRoute.appRoute);
          if (!app) {
            return sendError(res, 404, 'ParentResourceNotFound', `The parent resource for ${providerRoute.typePath} was not found.`);
          }
          if (functionsRouter?.requiresNativeWorker(app.id)) return sendError(res, 501, 'NativeFunctionsKeysNotImplemented', 'Native worker keys are owned by the Functions host; ARM key management is not implemented.');
          const fn = store.getResource(webFunctionKeysRoute.functionRoute);
          if (!fn) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${webFunctionKeysRoute.functionRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          return sendJson(res, 200, {
            keys: {
              default: deterministicFunctionKey(webFunctionKeysRoute.appName, webFunctionKeysRoute.functionName),
            },
          });
        }

        const webFunctionSecretsRoute = webFunctionListSecretsRoute(providerRoute);
        if (webFunctionSecretsRoute && method === 'POST') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const app = store.getResource(webFunctionSecretsRoute.appRoute);
          if (!app) {
            return sendError(res, 404, 'ParentResourceNotFound', `The parent resource for ${providerRoute.typePath} was not found.`);
          }
          if (functionsRouter?.requiresNativeWorker(app.id)) return sendError(res, 501, 'NativeFunctionsKeysNotImplemented', 'Native worker keys are owned by the Functions host; ARM key management is not implemented.');
          const fn = store.getResource(webFunctionSecretsRoute.functionRoute);
          if (!fn) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${webFunctionSecretsRoute.functionRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          const bindings = Array.isArray(fn.properties?.config?.bindings) ? fn.properties.config.bindings : [];
          const httpTrigger = bindings.find(binding => String(binding?.type ?? '').toLowerCase() === 'httptrigger');
          const route = String(httpTrigger?.route ?? webFunctionSecretsRoute.functionName).replace(/^\/+/, '');
          const key = deterministicFunctionKey(webFunctionSecretsRoute.appName, webFunctionSecretsRoute.functionName);
          const appHostName = app.properties?.defaultHostName ?? `${webFunctionSecretsRoute.appName}.azurewebsites.net`;
          return sendJson(res, 200, {
            key,
            trigger_url: `https://${appHostName}/api/${route}?code=${encodeURIComponent(key)}`,
          });
        }

        const webSyncTriggersRoute = webSyncFunctionTriggersRoute(providerRoute);
        if (webSyncTriggersRoute && method === 'POST') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const site = store.getResource(webSyncTriggersRoute);
          if (!site) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${webSyncTriggersRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          res.writeHead(204, { 'content-length': 0 });
          return res.end();
        }

        const webSyncTriggerStatusRoute = webListSyncFunctionTriggerStatusRoute(providerRoute);
        if (webSyncTriggerStatusRoute && method === 'POST') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const site = store.getResource(webSyncTriggerStatusRoute);
          if (!site) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${webSyncTriggerStatusRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          const functions = store.listResourcesByType({
            subscriptionId: providerRoute.subscriptionId,
            resourceGroupName: providerRoute.resourceGroupName,
            providerNamespace: 'Microsoft.Web',
            typePath: `sites/${webSyncTriggerStatusRoute.appName}/functions`,
          });
          return sendJson(res, 200, {
            value: functions.map(fn => ({
              functionName: String(fn.name ?? '').split('/').at(-1),
              triggerName: String(fn.name ?? '').split('/').at(-1),
              status: 'Success',
              details: null,
            })),
          });
        }

        const dataMigrationTaskCommand = dataMigrationTaskCommandRoute(providerRoute);
        if (dataMigrationTaskCommand && method === 'POST') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          if (!migrationRunner) {
            return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'No migration runner is configured for local task execution.');
          }
          const project = store.getResource({
            subscriptionId: providerRoute.subscriptionId,
            resourceGroupName: providerRoute.resourceGroupName,
            providerNamespace: 'Microsoft.DataMigration',
            typePath: `services/${dataMigrationTaskCommand.serviceName}/projects/${dataMigrationTaskCommand.projectName}`,
          });
          if (!project) {
            return sendError(res, 404, 'ParentResourceNotFound', `The parent resource for ${providerRoute.typePath} was not found.`);
          }
          const task = store.getResource(dataMigrationTaskCommand.taskRoute);
          if (!task) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${dataMigrationTaskCommand.taskRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          const body = await readBody(req);
          const result = await migrationRunner.commandTask({
            serviceName: dataMigrationTaskCommand.serviceName,
            projectName: dataMigrationTaskCommand.projectName,
            taskName: dataMigrationTaskCommand.taskName,
            body,
          });
          if (result.error) {
            return sendError(res, result.error.status, result.error.code, result.error.message);
          }
          return sendJson(res, result.status, result.body);
        }

        const dataMigrationTaskCollection = dataMigrationTaskCollectionRoute(providerRoute);
        if (dataMigrationTaskCollection && method === 'GET') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const project = store.getResource(dataMigrationTaskCollection.projectRoute);
          if (!project) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${dataMigrationTaskCollection.projectRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          if (!migrationRunner) {
            return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'No migration runner is configured for local task inspection.');
          }
          const result = migrationRunner.listTasks({
            serviceName: dataMigrationTaskCollection.serviceName,
            projectName: dataMigrationTaskCollection.projectName,
          });
          if (result.error) {
            return sendError(res, result.error.status, result.error.code, result.error.message);
          }
          return sendJson(res, 200, result.body);
        }

        const dataMigrationTaskItem = dataMigrationTaskItemRoute(providerRoute);
        if (dataMigrationTaskItem && method === 'GET') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const project = store.getResource(dataMigrationTaskItem.projectRoute);
          if (!project) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${dataMigrationTaskItem.projectRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          if (!migrationRunner) {
            return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'No migration runner is configured for local task inspection.');
          }
          const result = migrationRunner.getTask({
            serviceName: dataMigrationTaskItem.serviceName,
            projectName: dataMigrationTaskItem.projectName,
            taskName: dataMigrationTaskItem.taskName,
          });
          if (result.error) {
            return sendError(res, result.error.status, result.error.code, result.error.message);
          }
          return sendJson(res, 200, result.body);
        }

        const workflowTriggerInfoRoute = workflowTriggerReadRoute(providerRoute);
        if (workflowTriggerInfoRoute && method === 'GET') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const workflow = store.getResource(workflowTriggerInfoRoute.workflowRoute);
          if (!workflow) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${workflowTriggerInfoRoute.workflowRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          const trigger = workflow.properties?.definition?.triggers?.[workflowTriggerInfoRoute.triggerName];
          if (!trigger) {
            return sendError(res, 404, 'TriggerNotFound', `The workflow trigger '${workflowTriggerInfoRoute.triggerName}' was not found.`);
          }
          return sendJson(res, 200, {
            id: `${workflow.id}/triggers/${workflowTriggerInfoRoute.triggerName}`,
            name: workflowTriggerInfoRoute.triggerName,
            type: 'Microsoft.Logic/workflows/triggers',
            properties: {
              type: trigger.type,
              kind: trigger.kind ?? null,
              provisioningState: 'Succeeded',
              state: workflow.properties?.state ?? 'Enabled',
            },
          });
        }

        const workflowTriggerMgmtRoute = workflowTriggerActionRoute(providerRoute);
        if (workflowTriggerMgmtRoute && method === 'POST') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          if (!workflowRunner) {
            return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'No workflow runner is configured for local trigger execution.');
          }
          if (workflowTriggerMgmtRoute.action === 'listcallbackurl') {
            const result = workflowRunner.listCallbackUrl({
              workflowName: workflowTriggerMgmtRoute.workflowName,
              triggerName: workflowTriggerMgmtRoute.triggerName,
              origin: facadeOrigin(req),
              subscriptionId: providerRoute.subscriptionId,
              resourceGroupName: providerRoute.resourceGroupName,
              apiVersion,
            });
            if (result.error) {
              return sendError(res, result.error.status, result.error.code, result.error.message);
            }
            return sendJson(res, 200, result.body);
          }
          if (workflowTriggerMgmtRoute.action === 'reset') {
            const result = workflowRunner.resetTrigger({
              workflowName: workflowTriggerMgmtRoute.workflowName,
              triggerName: workflowTriggerMgmtRoute.triggerName,
            });
            if (result.error) {
              return sendError(res, result.error.status, result.error.code, result.error.message);
            }
            return sendJson(res, 200, result.body);
          }
        }

        const workflowTriggerHistoryRoute = workflowTriggerHistoriesRoute(providerRoute);
        if (workflowTriggerHistoryRoute && method === 'GET') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          if (!workflowRunner) {
            return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'No workflow runner is configured for local run inspection.');
          }
          const result = workflowRunner.listTriggerHistories({
            workflowName: workflowTriggerHistoryRoute.workflowName,
            triggerName: workflowTriggerHistoryRoute.triggerName,
          });
          if (result.error) {
            return sendError(res, result.error.status, result.error.code, result.error.message);
          }
          return sendJson(res, 200, result.body);
        }

        const workflowTriggerHistoryItem = workflowTriggerHistoryItemRoute(providerRoute);
        if (workflowTriggerHistoryItem && method === 'GET') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          if (!workflowRunner) {
            return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'No workflow runner is configured for local run inspection.');
          }
          const result = workflowRunner.getTriggerHistory({
            workflowName: workflowTriggerHistoryItem.workflowName,
            triggerName: workflowTriggerHistoryItem.triggerName,
            historyName: workflowTriggerHistoryItem.historyName,
          });
          if (result.error) {
            return sendError(res, result.error.status, result.error.code, result.error.message);
          }
          return sendJson(res, 200, result.body);
        }

        const workflowTriggerHistoryAction = workflowTriggerHistoryActionRoute(providerRoute);
        if (workflowTriggerHistoryAction && method === 'POST') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          if (!workflowRunner) {
            return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'No workflow runner is configured for local trigger execution.');
          }
          const result = await workflowRunner.resubmitTriggerHistory({
            workflowName: workflowTriggerHistoryAction.workflowName,
            triggerName: workflowTriggerHistoryAction.triggerName,
            historyName: workflowTriggerHistoryAction.historyName,
          });
          if (result.error) {
            return sendError(res, result.error.status, result.error.code, result.error.message);
          }
          const runLocation = `${facadeOrigin(req)}/subscriptions/${providerRoute.subscriptionId}/resourceGroups/${providerRoute.resourceGroupName}/providers/Microsoft.Logic/workflows/${workflowTriggerHistoryAction.workflowName}/runs/${result.body.id}?api-version=${apiVersion}`;
          return sendJson(res, 202, result.body, {
            location: runLocation,
          });
        }

        const workflowTriggerRoute = workflowTriggerRunRoute(providerRoute);
        if (workflowTriggerRoute && method === 'POST') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          if (!workflowRunner) {
            return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'No workflow runner is configured for local trigger execution.');
          }
          const body = await readBody(req);
          const result = await workflowRunner.invoke({
            workflowName: workflowTriggerRoute.workflowName,
            triggerName: workflowTriggerRoute.triggerName,
            body,
          });
          if (result.error) {
            return sendError(res, result.error.status, result.error.code, result.error.message);
          }
          const runLocation = `${facadeOrigin(req)}/subscriptions/${providerRoute.subscriptionId}/resourceGroups/${providerRoute.resourceGroupName}/providers/Microsoft.Logic/workflows/${workflowTriggerRoute.workflowName}/runs/${result.body.id}?api-version=${apiVersion}`;
          return sendJson(res, 202, result.body, {
            location: runLocation,
          });
        }

        const workflowRunItemRoute = workflowRunRoute(providerRoute);
        if (workflowRunItemRoute && method === 'GET') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          if (!workflowRunner) {
            return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'No workflow runner is configured for local run inspection.');
          }
          const result = await workflowRunner.getRun({
            workflowName: workflowRunItemRoute.workflowName,
            runId: workflowRunItemRoute.runId,
          });
          if (result.error) {
            return sendError(res, result.error.status, result.error.code, result.error.message);
          }
          return sendJson(res, 200, result.body);
        }

        const workflowRunMgmtRoute = workflowRunActionRoute(providerRoute);
        if (workflowRunMgmtRoute && method === 'POST') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          if (!workflowRunner) {
            return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'No workflow runner is configured for local run inspection.');
          }
          const result = await workflowRunner.cancelRun({
            workflowName: workflowRunMgmtRoute.workflowName,
            runId: workflowRunMgmtRoute.runId,
          });
          if (result.error) {
            return sendError(res, result.error.status, result.error.code, result.error.message);
          }
          return sendJson(res, 200, result.body);
        }

        const workflowRunActionsRoute = workflowRunActionsCollectionRoute(providerRoute);
        if (workflowRunActionsRoute && method === 'GET') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          if (!workflowRunner) {
            return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'No workflow runner is configured for local run inspection.');
          }
          const result = await workflowRunner.listRunActions({
            workflowName: workflowRunActionsRoute.workflowName,
            runId: workflowRunActionsRoute.runId,
          });
          if (result.error) {
            return sendError(res, result.error.status, result.error.code, result.error.message);
          }
          return sendJson(res, 200, result.body);
        }

        const workflowRunActionItem = workflowRunActionItemRoute(providerRoute);
        if (workflowRunActionItem && method === 'GET') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          if (!workflowRunner) {
            return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'No workflow runner is configured for local run inspection.');
          }
          const result = await workflowRunner.getRunAction({
            workflowName: workflowRunActionItem.workflowName,
            runId: workflowRunActionItem.runId,
            actionName: workflowRunActionItem.actionName,
          });
          if (result.error) {
            return sendError(res, result.error.status, result.error.code, result.error.message);
          }
          return sendJson(res, 200, result.body);
        }

        const workflowRunsRoute = workflowRunsCollectionRoute(providerRoute);
        if (workflowRunsRoute && method === 'GET') {
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          if (!workflowRunner) {
            return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'No workflow runner is configured for local run inspection.');
          }
          const result = await workflowRunner.listRuns({
            workflowName: workflowRunsRoute.workflowName,
          });
          if (result.error) {
            return sendError(res, result.error.status, result.error.code, result.error.message);
          }
          return sendJson(res, 200, result.body);
        }

        const aksUpgradeProfile = aksUpgradeProfileRoute(providerRoute);
        if (aksUpgradeProfile) {
          if (method !== 'GET') return sendError(res, 405, 'MethodNotAllowed', 'AKS upgradeProfiles supports GET.');
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const profile = store.aksUpgradeProfile(aksUpgradeProfile.route);
          if (!profile) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${aksUpgradeProfile.route.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          return sendJson(res, 200, profile);
        }

        const aksManagedClusterAction = aksManagedClusterActionRoute(providerRoute);
        if (aksManagedClusterAction) {
          if (method !== 'POST') return sendError(res, 405, 'MethodNotAllowed', 'AKS managed-cluster actions support POST.');
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const body = await readBody(req);
          const result = aksManagedClusterAction.action === 'resetserviceprincipalprofile'
            ? store.resetAksServicePrincipalProfile(aksManagedClusterAction.route, body)
            : store.rotateAksClusterCertificates(aksManagedClusterAction.route);
          if (result?.error) {
            return sendError(res, result.error.status, result.error.code, result.error.message);
          }
          if (!result) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${aksManagedClusterAction.route.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          if (typeof onResourcePut === 'function') {
            onResourcePut({
              store,
              providerRoute: aksManagedClusterAction.route,
              resourceType: 'Microsoft.ContainerService/managedClusters',
              body: result,
              apiVersion,
              capability: capabilityForResourceType('Microsoft.ContainerService/managedClusters'),
              resource: result,
            });
          }
          const operationId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
          const operationUrl = `${facadeOrigin(req)}/subscriptions/${providerRoute.subscriptionId}/providers/Microsoft.Resources/operationStatuses/${operationId}?api-version=2022-09-01`;
          return sendJson(res, 202, result, {
            'azure-asyncoperation': operationUrl,
            location: operationUrl,
            'retry-after': '0',
          });
        }

        const aksAgentPoolAction = aksAgentPoolActionRoute(providerRoute);
        if (aksAgentPoolAction) {
          if (method !== 'POST') return sendError(res, 405, 'MethodNotAllowed', 'AKS agent-pool actions support POST.');
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const cluster = store.getResource(aksAgentPoolAction.clusterRoute);
          if (!cluster) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${aksAgentPoolAction.clusterRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          const storeResult = store.upgradeAksAgentPoolNodeImage(aksAgentPoolAction.agentPoolRoute);
          if (!storeResult) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${aksAgentPoolAction.agentPoolRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          if (kubernetesRouter) {
            const runtimeResult = await kubernetesRouter.clusterManager?.upgradeNodeImageVersion?.(cluster, aksAgentPoolAction.poolName);
            if (runtimeResult?.error) {
              return sendError(res, runtimeResult.error.status, runtimeResult.error.code, runtimeResult.error.message);
            }
          }
          const refreshed = store.getResource(aksAgentPoolAction.agentPoolRoute) ?? storeResult;
          const operationId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
          const operationUrl = `${facadeOrigin(req)}/subscriptions/${providerRoute.subscriptionId}/providers/Microsoft.Resources/operationStatuses/${operationId}?api-version=2022-09-01`;
          return sendJson(res, 202, refreshed, {
            'azure-asyncoperation': operationUrl,
            location: operationUrl,
            'retry-after': '0',
          });
        }

        const aksCredentialRoute = aksCredentialActionRoute(providerRoute);
        if (aksCredentialRoute) {
          if (method !== 'POST') return sendError(res, 405, 'MethodNotAllowed', 'AKS credential actions support POST.');
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const cluster = store.getResource(aksCredentialRoute.route);
          const credentials = kubernetesRouter && cluster
            ? await kubernetesRouter.listClusterCredentials(cluster, aksCredentialRoute.role, {
                serverFqdn: url.searchParams.get('server-fqdn') ?? null,
                format: url.searchParams.get('format') ?? null,
              })
            : store.listAksCredentials(aksCredentialRoute.route, aksCredentialRoute.role);
          if (credentials?.error) {
            return sendError(res, credentials.error.status, credentials.error.code, credentials.error.message);
          }
          if (!credentials) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${aksCredentialRoute.route.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          return sendJson(res, 200, credentials);
        }

        const aksRunCommand = aksRunCommandRoute(providerRoute);
        if (aksRunCommand) {
          if (method !== 'POST') return sendError(res, 405, 'MethodNotAllowed', 'AKS runCommand supports POST.');
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const cluster = store.getResource(aksRunCommand.route);
          if (!cluster) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${aksRunCommand.route.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          if (!kubernetesRouter) {
            return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'No Kubernetes runtime is configured for AKS runCommand.');
          }
          const body = await readBody(req);
          const result = await kubernetesRouter.runCommand(cluster, body, apiVersion);
          if (result?.error) {
            return sendError(res, result.error.status, result.error.code, result.error.message);
          }
          if (result?.accepted) {
            res.writeHead(202, result.headers ?? {});
            res.end();
            return;
          }
          return sendJson(res, 200, result?.body ?? {});
        }

        const aksCommandResult = aksCommandResultRoute(providerRoute);
        if (aksCommandResult) {
          if (method !== 'GET') return sendError(res, 405, 'MethodNotAllowed', 'AKS commandResults supports GET.');
          if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
            return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
          }
          const cluster = store.getResource(aksCommandResult.route);
          if (!cluster) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${aksCommandResult.route.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          if (!kubernetesRouter) {
            return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'No Kubernetes runtime is configured for AKS command result inspection.');
          }
          const result = await kubernetesRouter.getCommandResult(cluster, aksCommandResult.commandId);
          if (!result) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${providerRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          return sendJson(res, 200, result);
        }

        const metricStatus = metricAlertStatusRoute(providerRoute);
        if (metricStatus) {
          if (method !== 'GET') return sendError(res, 405, 'MethodNotAllowed', 'Metric alert status supports GET.');
          const alertResource = store.getResource(metricStatus.alertRoute);
          if (!alertResource) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${metricStatus.alertRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          if (!metricStore) {
            return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'No metric store is configured for local alert status inspection.');
          }
          const alertState = metricStore.getAlertState(alertResource.id);
          return sendJson(res, 200, metricAlertStatusBody(alertResource, alertState));
        }

        const metricQueryRoute = metricQueryExtensionRoute(providerRoute);
        if (metricQueryRoute) {
          if (method !== 'GET') return sendError(res, 405, 'MethodNotAllowed', 'Metric queries support GET.');
          const scopeResource = store.getResource(metricQueryRoute.scopeRoute);
          if (!scopeResource) {
            return sendError(res, 404, 'ResourceNotFound', `The Resource '${metricQueryRoute.scopeRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
          }
          if (!metricStore) {
            return sendError(res, 501, 'GlobalStackRouteNotImplemented', 'No metric store is configured for local metric queries.');
          }
          const metricName = url.searchParams.get('metricnames') ?? url.searchParams.get('metricName') ?? '';
          const metricNamespace = url.searchParams.get('metricnamespace') ?? url.searchParams.get('metricNamespace') ?? '';
          const aggregation = url.searchParams.get('aggregation') ?? 'Average';
          if (!metricName || !metricNamespace) {
            return sendError(res, 400, 'BadRequest', 'Metric query requires metricnames and metricnamespace.');
          }
          const timespan = url.searchParams.get('timespan');
          const { start, end } = parseTimespan(timespan);
          const queryScopes = metricQueryScopes(scopeResource);
          const samples = queryScopes.flatMap(scope => metricStore.listSamples({
            scope,
            metricNamespace,
            metricName,
            start,
            end,
          }));
          return sendJson(res, 200, metricQueryBody({
            scopeResource,
            metricName,
            metricNamespace,
            aggregation,
            timespan,
            samples,
          }));
        }

        if (method === 'GET') {
          const error = missingDatabaseParent(store, providerRoute, resourceType, apiVersion);
          if (error) return sendError(res, 404, error.code, error.message);
        }
        const publicDns = apiVersion === '2018-05-01' && providerRoute.providerNamespace.toLowerCase() === 'microsoft.network'
          && /^dnsZones\//i.test(providerRoute.typePath);
        if (publicDns && method === 'GET') {
          const result = publicDnsRead(store, providerRoute);
          if (result) return sendJson(res, result.status, result.body);
        }

        if (!capability) {
          if (webAppConfig && method === 'GET') {
            return sendJson(res, 200, webAppConfig);
          }
          const invalid = invalidNamespace(providerRoute.providerNamespace);
          if (invalid) return sendJson(res, invalid.status, invalid.body);
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Add this exact resource type to the capability registry, bind a real emulator or metadata facade, and add conformance tests before returning success.',
            },
          ]);
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.Insights'
          && (
            (resourceType.startsWith(monitorScopeType + '/') && !(method === 'GET' && /^[^/]+\/[^/]+\/(privateLinkResources|privateEndpointConnections)$/.test(resourceType)))
            || resourceType.startsWith('Microsoft.Insights/metricAlerts/')
            || resourceType.startsWith('Microsoft.Insights/actionGroups/')
            || resourceType.startsWith('Microsoft.Insights/activityLogAlerts/')
            || resourceType.startsWith('Microsoft.Insights/diagnosticSettings/')
          )
          && !exactCapabilityForResourceType(resourceType)
        ) {
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure Monitor child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.EventGrid'
          && (
            resourceType.startsWith('Microsoft.EventGrid/systemTopics/')
            || resourceType.startsWith('Microsoft.EventGrid/topics/')
            || resourceType.startsWith('Microsoft.EventGrid/eventSubscriptions/')
          )
          && !exactCapabilityForResourceType(resourceType)
        ) {
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure Event Grid child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        if (method === 'GET' && resourceType.toLowerCase() === 'microsoft.network/privatednszones/all' && isCollectionRoute(providerRoute)) {
          const parent = nearestCapabilityParentRoute(providerRoute);
          if (!store.getResource(parent)) {
            const notFound = azureNotFoundFor({ method, resourceType, providerRoute, store });
            return sendError(res, notFound.status, notFound.code, notFound.message);
          }
          const value = privateRecordTypes.flatMap(type => store.listResourcesByType({ ...parent, typePath: `${parent.typePath}/${type}` }));
          return sendJson(res, 200, { value });
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.Network'
          && (
            (resourceType.startsWith('Microsoft.Network/virtualNetworks/') && resourceType !== 'Microsoft.Network/virtualNetworks/subnets')
            || resourceType.startsWith('Microsoft.Network/privateEndpoints/')
            || resourceType.startsWith('Microsoft.Network/dnsZones/')
            || resourceType.startsWith('Microsoft.Network/privateDnsZones/')
            || resourceType.startsWith('Microsoft.Network/applicationGateways/')
            || resourceType.startsWith('Microsoft.Network/virtualNetworkGateways/')
            || resourceType.startsWith('Microsoft.Network/loadBalancers/')
            || resourceType.startsWith('Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies/')
            || resourceType.startsWith('Microsoft.Network/FrontDoorWebApplicationFirewallPolicies/')
          )
          && !exactCapabilityForResourceType(resourceType)
        ) {
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure Network child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.DBforPostgreSQL'
          && resourceType.startsWith('Microsoft.DBforPostgreSQL/flexibleServers/')
          && resourceType !== 'Microsoft.DBforPostgreSQL/flexibleServers/databases'
          && resourceType !== 'Microsoft.DBforPostgreSQL/flexibleServers/administrators'
          && !exactCapabilityForResourceType(resourceType)
        ) {
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure PostgreSQL child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.DBforMySQL'
          && resourceType.startsWith('Microsoft.DBforMySQL/flexibleServers/')
          && resourceType !== 'Microsoft.DBforMySQL/flexibleServers/databases'
          && !exactCapabilityForResourceType(resourceType)
        ) {
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure MySQL child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        const eventHubsKeys = eventHubsListKeysResponse({ store, method, pathname });
        if (eventHubsKeys) return sendJson(res, eventHubsKeys.status, eventHubsKeys.body);
        if (/^Microsoft\.DocumentDB\/databaseAccounts\/(tables|sqlDatabases\/containers\/(storedProcedures|userDefinedFunctions|triggers))$/.test(resourceType)
            && isCollectionRoute(providerRoute) && ['DELETE', 'PUT', 'PATCH'].includes(method)) {
          return sendError(res, 405, 'MethodNotAllowed', 'Only GET is supported on the collection.');
        }
        if (method === 'GET' && cosmosThroughputTypes.has(resourceType)) {
          const cosmosThroughput = cosmosThroughputResponse({ store, method, pathname: operationId({ kind: 'resource', providerRoute }) });
          if (cosmosThroughput) return sendJson(res, cosmosThroughput.status, cosmosThroughput.body);
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.DocumentDB'
          && resourceType.startsWith('Microsoft.DocumentDB/databaseAccounts/')
          && !(method === 'PUT' && cosmosThroughputTypes.has(resourceType))
          && ![
            'Microsoft.DocumentDB/databaseAccounts/sqlDatabases',
            'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers',
            // Data-role assignments are already created by template deployments; direct ARM must match.
            'Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments',
          ].includes(resourceType)
          && !exactCapabilityForResourceType(resourceType)
        ) {
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure Cosmos DB child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.Cache'
          && resourceType.startsWith('Microsoft.Cache/redis/')
          && !exactCapabilityForResourceType(resourceType)
        ) {
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure Redis child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.Logic'
          && resourceType.startsWith('Microsoft.Logic/workflows/')
          && !exactCapabilityForResourceType(resourceType)
        ) {
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure Logic workflow child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.Cdn'
          && (
            resourceType.startsWith('Microsoft.Cdn/profiles/')
            || resourceType.startsWith('Microsoft.Cdn/operationResults')
            || resourceType.startsWith('Microsoft.Cdn/operationStatus')
          )
          && !exactCapabilityForResourceType(resourceType)
        ) {
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure CDN and Front Door child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.AppConfiguration'
          && resourceType.startsWith('Microsoft.AppConfiguration/configurationStores/')
          && !exactCapabilityForResourceType(resourceType)
        ) {
          if (method === 'GET' && resourceType === 'Microsoft.AppConfiguration/configurationStores/replicas' && isCollectionRoute(providerRoute)) {
            if (!store.getResource(nearestCapabilityParentRoute(providerRoute))) return sendError(res, 404, 'ResourceNotFound', 'The store was not found.');
            return sendJson(res, 200, { value: [] });
          }
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure App Configuration child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.App'
          && (
            resourceType.startsWith('Microsoft.App/managedEnvironments/')
            || resourceType.startsWith('Microsoft.App/containerApps/')
          )
          && !exactCapabilityForResourceType(resourceType)
        ) {
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure Container Apps child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.EventHub'
          && resourceType.startsWith('Microsoft.EventHub/namespaces/')
          && resourceType !== 'Microsoft.EventHub/namespaces/eventhubs'
          && !exactCapabilityForResourceType(resourceType)
        ) {
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure Event Hubs child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.Devices'
          && resourceType.startsWith('Microsoft.Devices/IotHubs/')
          && !exactCapabilityForResourceType(resourceType)
        ) {
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure IoT Hub child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.DigitalTwins'
          && resourceType.startsWith('Microsoft.DigitalTwins/digitalTwinsInstances/')
          && !exactCapabilityForResourceType(resourceType)
        ) {
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure Digital Twins child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.Storage'
          && resourceType.startsWith('Microsoft.Storage/storageAccounts/fileServices/shares/')
          && !exactCapabilityForResourceType(resourceType)
        ) {
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure Files child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.NetApp'
          && resourceType.startsWith('Microsoft.NetApp/netAppAccounts/capacityPools/volumes/')
          && !exactCapabilityForResourceType(resourceType)
        ) {
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure NetApp Files child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.Synapse'
          && resourceType.startsWith('Microsoft.Synapse/workspaces/')
          && resourceType !== 'Microsoft.Synapse/workspaces/sqlPools'
          && !exactCapabilityForResourceType(resourceType)
        ) {
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure Synapse workspace child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        if (
          providerRoute.providerNamespace === 'Microsoft.DataMigration'
          && resourceType.startsWith('Microsoft.DataMigration/services/')
          && resourceType !== 'Microsoft.DataMigration/services/projects'
          && resourceType !== 'Microsoft.DataMigration/services/projects/tasks'
          && !exactCapabilityForResourceType(resourceType)
        ) {
          return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`, [
            {
              code: 'ExplicitGap',
              message: 'Unsupported Azure Database Migration Service child and action routes must fail closed until captured and implemented.',
            },
          ]);
        }

        if (method === 'PATCH' && ['Microsoft.App/containerApps', 'Microsoft.App/jobs'].includes(resourceType) && !isCollectionRoute(providerRoute)) {
          const patch = await readBody(req);
          if (resourceType === 'Microsoft.App/containerApps' || patch?.properties?.configuration?.secrets !== undefined) {
            const existing = store.getResource(providerRoute);
            if (!existing) return sendError(res, 404, 'ResourceNotFound', 'The app or job was not found.');
            if (resourceType === 'Microsoft.App/containerApps' && patch?.properties?.configuration?.ingress === null && resourceResponse(existing).properties.configuration?.ingress) {
              return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', 'Removing the ingress of an app is not supported locally.');
            }
            if (resourceType === 'Microsoft.App/containerApps' && (patch?.properties?.environmentId || patch?.properties?.managedEnvironmentId)) {
              patch.properties.environmentId ??= patch.properties.managedEnvironmentId;
              patch.properties.managedEnvironmentId ??= patch.properties.environmentId;
            }
            const body = mergePatch(resourceResponse(existing), patch);
            const result = putProviderResource({ providerRoute, apiVersion, body, direct: true, caller: req.armCaller });
            return sendJson(res, result.status, result.body);
          }
        }

        if (method === 'PATCH' && Object.hasOwn(patchableAccounts, resourceType) && !isCollectionRoute(providerRoute)) {
          const result = patchAccount({ providerRoute, apiVersion, body: await readBody(req), resourceType });
          if (resourceType === 'Microsoft.DBforPostgreSQL/flexibleServers' && result.status === 200) {
            const origin = facadeOrigin(req);
            return sendJson(res, 202, result.body, {
              'azure-asyncoperation': `${origin}/subscriptions/${providerRoute.subscriptionId}/providers/Microsoft.Resources/operationStatuses/completed-${randomUUID()}?api-version=2022-09-01`,
              location: `${origin}${pathname}?api-version=${encodeURIComponent(apiVersion)}`, 'retry-after': '0',
            });
          }
          return sendJson(res, result.status, result.body);
        }

        if (resourceType === monitorScopeType + '/privateLinkResources') {
          const parent = nearestCapabilityParentRoute(providerRoute), scope = parent && store.getResource(parent);
          if (!scope) return sendError(res, 404, 'ParentResourceNotFound', 'The private link scope was not found.');
          const regions = new Set(store.listResourcesByType({ ...parent, typePath: parent.typePath + '/scopedResources' })
            .map(link => store.resources.get(link.properties.linkedResourceId.toLowerCase()))
            .filter(target => target?.type === 'Microsoft.OperationalInsights/workspaces' && typeof target.location === 'string')
            .map(target => target.location.toLowerCase().replaceAll(' ', '')));
          const group = { id: scope.id + '/privateLinkResources/azuremonitor', name: 'azuremonitor', type: resourceType,
            properties: { groupId: 'azuremonitor',
              requiredMembers: ['api', 'global.in.ai', 'profiler', 'live', 'diagservicesquery', 'snapshot', 'agentsolutionpackstore', 'dce-global',
                ...[...regions].flatMap(region => [`oms-${region}`, `ods-${region}`, `agent-${region}`])],
              requiredZoneNames: ['privatelink.monitor.azure.com', 'privatelink.oms.opinsights.azure.com', 'privatelink.ods.opinsights.azure.com',
                'privatelink.agentsvc.azure-automation.net', 'privatelink.blob.core.windows.net'] } };
          if (isCollectionRoute(providerRoute)) return sendJson(res, 200, { value: [group], nextLink: null });
          return /\/azuremonitor$/i.test(providerRoute.typePath) ? sendJson(res, 200, group) : sendError(res, 404, 'ResourceNotFound', 'Resource not found.');
        }
        if ((resourceType === monitorScopeType || resourceType === monitorLinkType) && method !== 'GET' && isCollectionRoute(providerRoute)) {
          return sendError(res, 405, 'MethodNotAllowed', 'Specify a resource name.');
        }
        if (resourceType === monitorScopeType && method === 'PATCH') {
          const patch = await readBody(req);
          // The parser answers malformed JSON with the text as its only field.
          if (!plain(patch) || (typeof patch.raw === 'string' && Object.keys(patch).length === 1)) return sendError(res, 400, 'BadRequest', 'Expected a JSON object body.');
          const existing = store.getResource(providerRoute);
          if (!existing) return sendError(res, 404, 'ResourceNotFound', 'Private link scope not found.');
          const result = putProviderResource({ providerRoute, apiVersion, body: patch, policyBase: existing, caller: req.armCaller });
          return sendJson(res, result.status, result.body);
        }
        if (method === 'PUT') {
          const body = await readBody(req);
          if (vaultName && store.deletedVaults.get(vaultName) !== beforeRead) {
            return sendError(res, 409, 'Conflict', 'The deleted vault changed during the request.');
          }
          if (body === null && ['Microsoft.Storage/storageAccounts', 'Microsoft.Storage/storageAccounts/fileServices/shares'].includes(resourceType)) {
            return sendError(res, 400, 'InvalidRequestContent', 'The request body must be an object.');
          }
          if (resourceType === 'Microsoft.KeyVault/vaults/accessPolicies') {
            const [vaultName, , operation] = providerRoute.typePath.split('/').slice(1);
            const vaultRoute = { ...providerRoute, typePath: `vaults/${vaultName}` };
            const vault = store.getResource(vaultRoute);
            if (!vault) return sendJson(res, 404, { error: { code: 'ResourceNotFound', message: `The Resource 'Microsoft.KeyVault/vaults/${vaultName}' under resource group '${providerRoute.resourceGroupName}' was not found. For more details please go to https://aka.ms/ARMResourceNotFoundFix` } });
            if (!plain(body)) return sendError(res, 400, 'InvalidRequestContent', 'The request body must be an object.');
            const policies = updatedAccessPolicies(vault.properties?.accessPolicies, operation, body.properties?.accessPolicies);
            if (!policies) return sendJson(res, accessPoliciesOperationNotPermitted.status, accessPoliciesOperationNotPermitted.body);
            store.setVaultAccessPolicies(vaultRoute, policies);
            return sendJson(res, 200, { id: `${vault.id}/accessPolicies/`, type: 'Microsoft.KeyVault/vaults/accessPolicies', properties: { accessPolicies: policies } });
          }
          const result = putProviderResource({ providerRoute, apiVersion, body, ifMatch: req.headers['if-match'], provisioningFault: req.provisioningFault, direct: true, caller: req.armCaller });
          if (productApiLinkedApiRoute && result.status < 400 && result.body) {
            const linkedApi = store.getResource(productApiLinkedApiRoute);
            if (!linkedApi) {
              return sendError(res, 404, 'ResourceNotFound', `The Resource '${productApiLinkedApiRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
            }
            result.body = apiManagementProductApiContract(result.body, linkedApi);
          }
          const operationId = `${result.completedCreate ? 'completed-' : ''}${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
          const linkHeaders = result.asyncOperation && resourceType === linkType && linkOperationHeaders(req, providerRoute, operationId, apiVersion, result.retryAfterSeconds);
          const operationUrl = `${facadeOrigin(req)}/subscriptions/${providerRoute.subscriptionId}/providers/Microsoft.Resources/operationStatuses/${operationId}?api-version=2022-09-01`;
          if (result.asyncOperation && !result.completedCreate) {
            store.registerAsyncOperation?.(operationKey(linkHeaders ? linkHeaders.location : operationUrl), { providerRoute, result });
          }
          if (linkHeaders) return sendJson(res, result.status, result.body, linkHeaders);
          // Location answers with the resource itself, which is what a client that takes the final state from it expects.
          return sendJson(res, result.status, result.body, result.asyncOperation ? {
            'azure-asyncoperation': operationUrl,
            location: `${facadeOrigin(req)}${pathname}?api-version=${encodeURIComponent(apiVersion)}`,
            'retry-after': String(result.retryAfterSeconds ?? 0),
          } : result.resourceLocation ? { location: result.body.id } : {});
        }

        if (method === 'GET') {
          if (webAppConfig) {
            return sendJson(res, 200, webAppConfig);
          }
          // A captured missing-role response must not hide an assignment that exists in the store.
          if (resourceType === 'Microsoft.Authorization/roleAssignments') {
            const assignment = store.getResource(providerRoute);
            if (assignment) return sendJson(res, 200, assignment);
            const name = providerRoute.typePath.split('/').at(-1);
            return sendJson(res, 404, { error: { code: 'RoleAssignmentNotFound', message: `The role assignment '${name}' is not found.` } });
          }
          if (resourceType === 'Microsoft.KeyVault/vaults/accessPolicies') return sendJson(res, accessPoliciesNotReadable.status, accessPoliciesNotReadable.body);
          const validation = capturedProviderValidation({ method, resourceType, providerRoute });
          if (validation) return sendJson(res, validation.status, validation.body);
          const storageParent = storageAccountParentRoute(providerRoute);
          if (storageParent && resourceType === 'Microsoft.Storage/storageAccounts/accountMigrations'
            && providerRoute.typePath.endsWith('/accountMigrations/default')) {
            const account = store.resources.get(operationId({ kind: 'resource', providerRoute: storageParent }).toLowerCase());
            if (account) return sendJson(res, 200, {
              id: `${account.id}/accountMigrations/default`, name: 'default', type: resourceType,
              properties: { targetSkuName: account.sku?.name ?? null },
            });
          }
          const storageParentState = storageParent ? store.resourceProvisioningState(storageParent) : null;
          if (storageParent && resourceType !== 'Microsoft.Storage/storageAccounts' && storageParentState && storageParentState !== 'Succeeded') {
            return sendJson(res, 409, storageAccountNotProvisioned().body);
          }
          if (isCollectionRoute(providerRoute)) {
            const connections = targetConnections(providerRoute);
            if (connections) return sendJson(res, 200, { value: connections });
            const parent = nearestCapabilityParentRoute(providerRoute);
            if ((resourceType === 'Microsoft.NetApp/netAppAccounts/capacityPools/volumes' && !parent) || (parent && !store.getResource(parent))) {
              if (resourceType.toLowerCase() === 'microsoft.eventhub/namespaces/eventhubs/consumergroups') {
                const namespace = nearestCapabilityParentRoute(parent);
                if (namespace && store.getResource(namespace)) return sendJson(res, 200, { value: [] });
              }
              const notFound = azureNotFoundFor({ method, resourceType, providerRoute, store });
              return sendError(res, notFound.status, notFound.code, notFound.message);
            }
            const resources = store.listResourcesByType(providerRoute);
            if (resourceType.toLowerCase() === 'microsoft.storage/storageaccounts/tableservices') {
              return sendJson(res, 200, { value: resources.map(item => store.tableServiceRead(item, apiVersion)) });
            }
            if ((resourceType === 'Microsoft.Storage/storageAccounts/blobServices/containers'
              || resourceType === 'Microsoft.Storage/storageAccounts/fileServices/shares')
              && !url.searchParams.has('$expand')) {
              // The list contains copies. Preserve metadata for subsequent reads of individual children.
              for (const resource of resources) {
                if (resource.properties) delete resource.properties.metadata;
              }
            }
            return sendJson(res, 200, { value: serverFirewallTypes.includes(resourceType)
              ? resources.map(serverFirewallBody) : resources.map(item => withNatGatewaySubnets(store, item)) });
          }
          const productApiLinkedApiRoute = apiManagementProductApiLinkedApiRoute(providerRoute);
          if (sqlAudit[resourceType]) {
            if (!providerRoute.typePath.endsWith('/default')) return sendError(res, 400, 'BadRequest', 'The SQL audit setting name must be default.');
            const parent = store.getResource(nearestCapabilityParentRoute(providerRoute));
            if (!parent) return sendError(res, 404, 'ResourceNotFound', 'The parent was not found.');
            return sendJson(res, 200, store.getResource(providerRoute) ?? {
              id: parent.id + '/' + resourceType.split('/').at(-1) + '/default', name: 'default', type: resourceType, properties: { state: 'Disabled' },
            });
          }
          const assessment = resourceType === 'Microsoft.Sql/servers/sqlVulnerabilityAssessments';
          if (assessment || resourceType === 'Microsoft.Sql/servers/connectionPolicies') {
            const server = store.getResource(nearestCapabilityParentRoute(providerRoute)), collection = resourceType.split('/').at(-1);
            if (!server || !providerRoute.typePath.toLowerCase().endsWith(`/${collection.toLowerCase()}/default`)) {
              return sendError(res, 404, 'ResourceNotFound', assessment ? 'The assessment was not found.' : 'The connection policy was not found.');
            }
            return sendJson(res, 200, store.getResource(providerRoute) ?? { id: `${server.id}/${collection}/default`, name: 'default', type: resourceType,
              properties: assessment ? { state: 'Disabled' } : { connectionType: 'Default' } });
          }
          const connections = targetConnections(providerRoute);
          if (connections) return sendJson(res, 200, connections[0]);
          const resource = store.getResource(providerRoute);
          if (!resource) {
            const fallback = storageParent && storageParentState === 'Succeeded'
              && defaultStorageService(resourceType, store.getResource(storageParent), providerRoute.typePath.split('/').at(-1));
            if (fallback) return sendJson(res, 200, fallback);
          } else {
            if (productApiLinkedApiRoute) {
              const linkedApi = store.getResource(productApiLinkedApiRoute);
              if (!linkedApi) {
                return sendError(res, 404, 'ResourceNotFound', `The Resource '${productApiLinkedApiRoute.typePath}' under resource group '${providerRoute.resourceGroupName}' was not found.`);
              }
              return sendJson(res, 200, apiManagementProductApiContract(resource, linkedApi));
            }
            if (resourceType === 'Microsoft.Storage/storageAccounts/blobServices/containers') {
              return sendJson(res, 200, { ...resource, properties: { publicAccess: 'None', ...resource.properties } });
            }
            if (resourceType.toLowerCase() === 'microsoft.storage/storageaccounts/tableservices') {
              return sendJson(res, 200, store.tableServiceRead(resource, apiVersion));
            }
            if (serverFirewallTypes.includes(resourceType)) return sendJson(res, 200, serverFirewallBody(resource));
            if (resourceType === immutabilityPolicy && policyMismatch(resource, req.headers['if-match'])) {
              return sendError(res, 412, 'ConditionNotMet', 'Policy etag mismatch.');
            }
            // Azure leaves this out of a single read only (captured). Terraform plans to remove what it did not send.
            if (resourceType === 'Microsoft.Network/virtualNetworkGateways') return sendJson(res, 200, without(resource, 'vpnClientConfiguration'));
            return sendJson(res, 200, withNatGatewaySubnets(store, resource));
          }
          if (resourceType === 'Microsoft.Network/virtualNetworks/subnets') {
            const parent = nearestCapabilityParentRoute(providerRoute);
            if (parent && store.getResource(parent)) return sendError(res, 404, 'NotFound', 'The requested subnet does not exist.');
          }
          const type = resourceType.toLowerCase();
          if (type === 'microsoft.eventhub/namespaces/eventhubs' || type === 'microsoft.eventhub/namespaces/eventhubs/consumergroups') {
            const namespace = { ...providerRoute, typePath: providerRoute.typePath.split('/').slice(0, 2).join('/') };
            if (store.getResource(namespace)) {
              if (type.endsWith('/consumergroups')) return sendError(res, 404, 'ConsumerGroupNotFound', 'The consumer group was not found.');
              return sendError(res, 404, 'EntityNotFound', 'The event hub was not found.');
            }
          }
          const storageReady = storageParent && store.resourceProvisioningState(storageParent) === 'Succeeded';
          const storageNotFound = storageReady ? storagePostDeleteNotFound(resourceType) : null;
          if (storageNotFound) return sendJson(res, storageNotFound.status, storageNotFound.body);
          const notFound = azureNotFoundFor({ method, resourceType, providerRoute, store });
          return sendError(res, notFound.status, notFound.code, notFound.message);
        }

        if (method === 'HEAD') {
          const validation = capturedProviderValidation({ method, resourceType, providerRoute });
          if (validation) {
            sendHeadStatus(res, validation.status);
            return;
          }
          const resource = store.getResource(providerRoute);
          if (!resource) {
            const notFound = azureNotFoundFor({ method, resourceType, providerRoute, store }) ?? { status: 404 };
            sendHeadStatus(res, notFound.status);
            return;
          }
          if (productApiLinkedApiRoute && !store.getResource(productApiLinkedApiRoute)) {
            sendHeadStatus(res, 404);
            return;
          }
          sendHeadStatus(res, 204);
          return;
        }

        if (method === 'DELETE') {
          if (targetConnections(providerRoute)) {
            return sendError(res, 501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.`);
          }
          if (resourceType === immutabilityPolicy || resourceType === 'Microsoft.Storage/storageAccounts/blobServices/containers') {
            if (isCollectionRoute(providerRoute)) return sendError(res, 405, 'MethodNotAllowed', 'Specify a container or policy to delete.');
            const id = operationId({ kind: 'resource', providerRoute }).toLowerCase();
            const policy = store.resources.get(resourceType === immutabilityPolicy ? id : id + '/immutabilitypolicies/default');
            if (resourceType === immutabilityPolicy && policy && req.headers['if-match'] === undefined) {
              return sendError(res, 412, 'ContainerImmutabilityPolicyFailure', 'Operation not allowed on immutability policy with incorrect etag.');
            }
            if (resourceType === immutabilityPolicy && policyMismatch(policy, req.headers['if-match']))
              return sendError(res, 412, 'ConditionNotMet', 'Policy etag mismatch.');
            if (policy?.properties.state === 'Locked') return sendError(res, 409, 'PolicyLocked', 'The container has a locked policy.');
          }
          const attachedEgress = resourceType !== monitorLinkType && rejectAttachedEgressDeletion(store, store.getResource(providerRoute));
          if (attachedEgress) return sendJson(res, attachedEgress.status, attachedEgress.body);
          const validation = capturedProviderValidation({ method, resourceType, providerRoute });
          if (validation) return sendJson(res, validation.status, validation.body);
          const storageParent = storageAccountParentRoute(providerRoute);
          const storageParentState = storageParent ? store.resourceProvisioningState(storageParent) : null;
          if (storageParent && resourceType !== 'Microsoft.Storage/storageAccounts' && storageParentState && storageParentState !== 'Succeeded') {
            return sendJson(res, 409, storageAccountNotProvisioned().body);
          }
          if (publicDns && /^dnsZones\/[^/]+\/(SOA|NS)\/@$/i.test(providerRoute.typePath)
            && store.getResource({ ...providerRoute, typePath: providerRoute.typePath.split('/').slice(0, 2).join('/') })) {
            return sendError(res, 400, 'BadRequest', 'The apex NS and SOA record sets cannot be deleted.');
          }
          const linked = resourceType.toLowerCase() === 'microsoft.network/privatednszones'
            && store.resources.ofType('Microsoft.Network/privateDnsZones/virtualNetworkLinks').find(link => link.id.toLowerCase().startsWith(`${operationId({ kind: 'resource', providerRoute }).toLowerCase()}/`));
          if (linked) {
            return sendError(res, 409, 'CannotDeleteResource', `Cannot delete resource while nested resources exist. Some existing nested resource IDs include: '${linked.id.split('/providers/').at(-1)}'. Please delete all nested resources before deleting this resource.`);
          }
          if (resourceType === 'Microsoft.ApiManagement/service/apiVersionSets' && isCollectionRoute(providerRoute)) {
            return sendError(res, 405, 'MethodNotAllowed', 'Specify a version set to delete.');
          }
          if (resourceType === 'Microsoft.Sql/servers/elasticPools' && isCollectionRoute(providerRoute)) {
            return sendError(res, 405, 'MethodNotAllowed', 'Specify an elastic pool to delete.');
          }
          const deletedResource = store.getResource(providerRoute);
          if (resourceType === replicationType && deletedResource) {
            const registry = store.getResource(nearestCapabilityParentRoute(providerRoute));
            if (registry && regionName(deletedResource.location) === regionName(registry.location) && registryChildren(registry, replicationType).length > 1) {
              const { status, body } = registryError('HomeReplicationCannotBeDeleted_MultipleReplications', 'Cannot delete the home replication while other replications are active.');
              return sendJson(res, status, body);
            }
          }
          if (deletedResource?.type === 'Microsoft.App/managedEnvironments' && environmentApps(deletedResource).length) {
            return sendError(res, 409, 'ManagedEnvironmentInUse', 'A container app still references this environment.');
          }
          if (deletedResource?.type === 'Microsoft.ApiManagement/service/apiVersionSets') {
            const id = deletedResource.id.toLowerCase();
            const service = id.slice(0, id.lastIndexOf('/apiversionsets/'));
            if (store.resources.ofType('Microsoft.ApiManagement/service/apis').some(api =>
              api.id.toLowerCase().startsWith(service + '/apis/') &&
              typeof api.properties.apiVersionSetId === 'string' && api.properties.apiVersionSetId.toLowerCase() === id)) {
              return sendError(res, 409, 'ApiVersionSetInUse', 'An API still references this version set.');
            }
          }
          if (deletedResource?.type === 'Microsoft.Sql/servers/elasticPools' && store.resources.ofType('Microsoft.Sql/servers/databases')
            .some(db => db.properties.elasticPoolId?.toLowerCase() === deletedResource.id.toLowerCase())) {
            return sendError(res, 409, 'ElasticPoolInUse', 'A database still references this elastic pool.');
          }
          if (deletedResource && resourceType.toLowerCase() === 'microsoft.network/privatednszones/virtualnetworklinks') {
            return deleteLinkLater(req, res, { providerRoute, resourceType, resource: deletedResource, apiVersion });
          }
          const byVault = resourceType === 'Microsoft.KeyVault/vaults' ? new Map() : undefined;
          const existed = store.deleteResource(providerRoute, byVault && (child => collectVaultChild(byVault, child)));
          const dnsZone = publicDns && resourceType.toLowerCase() === 'microsoft.network/dnszones';
          if (dnsZone) {
            markDnsDeletion(store, providerRoute, existed);
            if (!existed) return sendJson(res, 204);
          }
          releaseDatabricksManagedResourceGroup(store, deletedResource);
          if (!existed) {
            if (storageParentState === 'Succeeded') {
              const result = missingStorageDelete(resourceType, providerRoute);
              if (result) return sendJson(res, result.status, result.body);
            }
            if (acceptsDeleteMissing(resourceType)) return sendJson(res, 204);
            const notFound = azureNotFoundFor({ method, resourceType, providerRoute, store });
            if (notFound.body === undefined && notFound.status === 204) return sendJson(res, 204);
            return sendError(res, notFound.status, notFound.code, notFound.message);
          }
          recordSoftDeletion(store, deletedResource, byVault);
          if (typeof onResourceDelete === 'function') {
            onResourceDelete({
              store,
              providerRoute,
              resourceType,
              resource: deletedResource,
            });
          }
          if (resourceType === 'Microsoft.Network/virtualNetworks/subnets') {
            const parent = nearestCapabilityParentRoute(providerRoute);
            const location = (parent && store.getResource(parent)?.location) || deletedResource.location;
            return sendJson(res, 202, undefined, networkSecurityPlane.operationHeaders(req, providerRoute, location, apiVersion, { result: true }));
          }
          if (dnsZone) {
            return sendJson(res, 202, undefined, networkSecurityPlane.operationHeaders(req, providerRoute, 'global', apiVersion, { result: true }));
          }
          if (resourceType === monitorScopeType || resourceType === monitorLinkType) {
            return deletionAccepted(req, res, url, providerRoute.subscriptionId);
          }
          if (resourceType === 'Microsoft.KeyVault/vaults') return sendJson(res, 200);
          if (serverFirewallTypes.includes(resourceType)) {
            const operationId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
            const operationUrl = `${facadeOrigin(req)}/subscriptions/${providerRoute.subscriptionId}/providers/Microsoft.Resources/operationStatuses/${operationId}?api-version=2022-09-01`;
            return sendJson(res, 202, { operation: 'DropServerFirewallRulesManagementOperation', startTime: new Date().toISOString() }, {
              'azure-asyncoperation': operationUrl,
              location: operationUrl,
              'retry-after': '0',
            });
          }
          if (resourceType === 'Microsoft.ServiceBus/namespaces') {
            const operationId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
            const operationUrl = `${facadeOrigin(req)}/subscriptions/${providerRoute.subscriptionId}/providers/Microsoft.Resources/operationStatuses/${operationId}?api-version=2022-09-01`;
            return sendJson(res, 202, {
              status: 'Deleting',
              id: `/subscriptions/${providerRoute.subscriptionId}/resourceGroups/${providerRoute.resourceGroupName}/providers/${providerRoute.providerNamespace}/${providerRoute.typePath}`,
            }, {
              'azure-asyncoperation': operationUrl,
              location: operationUrl,
              'retry-after': '0',
            });
          }
          if (resourceType === 'Microsoft.Authorization/roleAssignments') return sendJson(res, 200, deletedResource);
          if (resourceType === 'Microsoft.Storage/storageAccounts') return sendJson(res, 200);
          if (resourceType.startsWith('Microsoft.Storage/storageAccounts/')) {
            const storageDeleteNoContentTypes = new Set([
              'Microsoft.Storage/storageAccounts/queueServices/queues',
              'Microsoft.Storage/storageAccounts/tableServices/tables',
            ]);
            return sendJson(res, storageDeleteNoContentTypes.has(resourceType) ? 204 : 200);
          }
          if (resourceType === 'Microsoft.EventGrid/topics' || resourceType === replicationType) return sendJson(res, 202);
          if (resourceType === 'Microsoft.ContainerService/managedClusters' || postgresTypes.has(resourceType)) return sendJson(res, 202);
          // The emulator completes these deletes immediately.
          if (/^Microsoft\.DocumentDB\/databaseAccounts(\/tables|\/sqlDatabases(\/containers(\/(storedProcedures|userDefinedFunctions|triggers))?)?)?$/i.test(resourceType)) return sendJson(res, 204);
          // A completed delete has no body on Azure.
          return sendJson(res, 200);
        }
      }

      if (rgRoute && rgRoute.resourceGroupName && rgRoute.rest.length === 0 && method === 'GET') {
        return sendJson(res, 200, {
          value: store.listResources(rgRoute.subscriptionId, rgRoute.resourceGroupName),
        });
      }

      if (lowered[0] === 'subscriptions' && lowered[2] === 'resources' && rawSegments.length === 3 && method === 'GET') {
        if (!url.searchParams.get('api-version')) return sendError(res, 400, 'MissingApiVersionParameter', 'The api-version query parameter is required.');
        if (['$top', '$skiptoken', '$orderby'].some(option => url.searchParams.has(option))) {
          return sendError(res, 501, 'NotImplemented', 'The $top, $skiptoken and $orderby options are not implemented for subscription resources.');
        }
        const expand = (url.searchParams.get('$expand') ?? '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
        const unknownExpand = expand.find(item => !['createdtime', 'changedtime', 'provisioningstate'].includes(item));
        if (unknownExpand) return sendError(res, 501, 'NotImplemented', `The $expand value '${unknownExpand}' is not implemented for subscription resources.`);
        const filter = url.searchParams.get('$filter');
        const wanted = inventoryFilter(filter, true);
        if (!wanted) {
          return sendError(res, 501, 'NotImplemented', "Join resourceType, resourceGroup or name eq '<value>' clauses with 'and'. Use resourceType alone or in groups, never both. Enclose each group of two or more resourceType clauses joined by 'or' in parentheses.");
        }
        // Azure lists tracked top-level resources here, without their properties.
        const value = store.listSubscriptionResources(rawSegments[1])
          .filter(resource => resource.type.split('/').length === 2
            && (wanted.resourcetype === undefined || resource.type.toLowerCase() === wanted.resourcetype)
            && (!wanted.types || wanted.types.has(resource.type.toLowerCase()))
            && (wanted.resourcegroup === undefined || resource.id.split('/')[4]?.toLowerCase() === wanted.resourcegroup)
            && (wanted.name === undefined || resource.name.toLowerCase() === wanted.name))
          .map(({ id, name, type, kind, location, sku, identity, managedBy, tags, properties }) => {
            const times = expand.length ? store.resourceTimestamps(id) : null;
            // A vault's sku lives in its properties; Azure's listing has none for it.
            return { id, name, type, ...(kind ? { kind } : {}), ...(managedBy ? { managedBy } : {}), location,
              ...(sku && type.toLowerCase() !== 'microsoft.keyvault/vaults' ? { sku } : {}), ...(identity ? { identity } : {}), tags: tags ?? {},
              ...(expand.includes('createdtime') ? { createdTime: times.createdTime } : {}),
              ...(expand.includes('changedtime') ? { changedTime: times.changedTime } : {}),
              ...(expand.includes('provisioningstate') ? { provisioningState: properties?.provisioningState ?? 'Succeeded' } : {}) };
          });
        return sendJson(res, 200, { value });
      }

      if (lowered[0] === 'subscriptions' && lowered[2] === 'providers' && rawSegments.length === 5 && method === 'GET') {
        const apiVersion = url.searchParams.get('api-version');
        if (!apiVersion) return sendError(res, 400, 'MissingApiVersionParameter', 'The api-version query parameter is required.');
        const namespace = providerNamespaces(rawSegments[1]).find(item => item.namespace.toLowerCase() === lowered[3]);
        if (!namespace) {
          return sendJson(res, 404, { error: { code: 'InvalidResourceNamespace', message: `The resource namespace '${rawSegments[3]}' is invalid.` } });
        }
        if (['2023-09-01', '2025-07-01'].includes(apiVersion) && lowered[3] === 'microsoft.operationalinsights' && lowered[4] === 'deletedworkspaces') return sendJson(res, 200, { value: [] });
        const type = namespace.resourceTypes.find(item => item.resourceType.toLowerCase() === lowered[4]);
        if (!type) {
          return sendJson(res, 404, { error: { code: 'InvalidResourceType', message: `The resource type could not be found in the namespace '${namespace.namespace}' for api version '${apiVersion}'.` } });
        }
        const azureType = azureResourceType(namespace.namespace, type.resourceType);
        if (azureType && !acceptsApiVersion(azureType, apiVersion)) {
          return sendJson(res, 404, { error: { code: 'InvalidResourceType', message: `The resource type '${azureType.resourceType}' could not be found in the namespace '${azureType.namespace}' for api version '${apiVersion}'. The supported api-versions are '${azureType.apiVersions.join(',')}'.` } });
        }
        if (azureType?.namespace === 'Microsoft.Authorization' && azureType.resourceType === 'roleAssignments') {
          return sendRoleAssignments(res, `/subscriptions/${rawSegments[1]}`, url);
        }
        const resources = store.listSubscriptionResourcesByType(rawSegments[1], `${namespace.namespace}/${type.resourceType}`);
        if (namespace.namespace === 'Microsoft.Network' && ['routeTables', 'applicationSecurityGroups', 'serviceEndpointPolicies'].includes(type.resourceType)) {
          return sendJson(res, 200, { value: networkSecurityPlane.networkList(resources) });
        }
        return sendJson(res, 200, { value: resources.map(item => withNatGatewaySubnets(store, item)) });
      }

      return sendError(res, 501, 'GlobalStackRouteNotImplemented', `No GlobalStack Azure route handles ${method} ${pathname}.`, [
        {
          code: 'ExplicitGap',
          message: 'Add this route through the capability registry and conformance tests before claiming support.',
        },
      ]);
    } catch (error) {
      if (error.code === 'GLOBALSTACK_BODY_TOO_LARGE') {
        res.setHeader('connection', 'close');
        return sendError(res, 413, 'RequestBodyTooLarge', 'ARM request body exceeds the 8 MiB limit.');
      }
      if (error instanceof StoreRefusal) return sendError(res, error.status, error.code, error.message);
      if (error instanceof JsonShapeError) return sendError(res, error.status, 'InvalidRequestContent', `The request content was invalid and could not be deserialized: '${error.message}'.`);
      const badGroup = error instanceof URIError && error.resourceGroupName ? resourceGroupNameError(error.resourceGroupName) : null;
      if (badGroup) return sendJson(res, badGroup.status, badGroup.body);
      if (error instanceof URIError || error.code === 'ERR_INVALID_URL') {
        return sendError(res, 400, 'InvalidRequestUrl', 'The request URL is malformed.');
      }
      // Do not expose exception messages or stacks, which may contain credentials or host paths.
      console.error('[globalstack:azure-control-plane] internal request failure');
      return sendError(res, 500, 'GlobalStackInternalError', 'An internal error occurred while processing the request.');
    } finally {
      activityLog?.record(req, res, { method, pathname, startedAt });
      store.recordCall({
        method,
        path: pathname,
        statusCode: res.statusCode,
        durationMs: Date.now() - startedAt,
      });
    }
  }
}

// Answers and messages captured from Azure (api-version 2023-05-01). Account names are unique across the emulator.
function storageNameAvailability(store, body) {
  const name = String(body?.name ?? '');
  if (String(body?.type ?? '').toLowerCase() !== 'microsoft.storage/storageaccounts') {
    return { status: 400, body: { error: { code: 'CheckNameAvailabilityInvalidType',
      message: `The check name availability request must have the account type as Microsoft.Storage/storageAccounts and not type ${body?.type ?? ''}.` } } };
  }
  if (!/^[a-z0-9]{3,24}$/.test(name)) {
    return { status: 200, body: { nameAvailable: false, reason: 'AccountNameInvalid',
      message: `${name} is not a valid storage account name. Storage account name must be between 3 and 24 characters in length and use numbers and lower-case letters only.` } };
  }
  const taken = [...store.resources.values()].some(resource => resource.type.toLowerCase() === 'microsoft.storage/storageaccounts' && resource.name.toLowerCase() === name);
  return { status: 200, body: taken ? { nameAvailable: false, reason: 'AlreadyExists', message: `The storage account named ${name} is already taken.` } : { nameAvailable: true } };
}

// Runtime stacks App Service and Functions offer, as Azure published them on 2026-12-09 (api-version 2025-05-01).
const stackCatalogs = new Map();
// Azure's region list as captured on 2026-12-09. Zone mappings differ per subscription in Azure; here logical zone n is physical zone n.
function subscriptionLocations(subscriptionId) {
  const id = name => `/subscriptions/${subscriptionId}/locations/${name}`;
  return regionCatalog().map(({ name, type, displayName, regionalDisplayName, metadata, zones }) => ({
    id: id(name), name, type, displayName, regionalDisplayName,
    metadata: { ...metadata, ...(metadata.pairedRegion ? { pairedRegion: metadata.pairedRegion.map(paired => ({ name: paired, id: id(paired) })) } : {}) },
    ...(zones ? { availabilityZoneMappings: Array.from({ length: zones }, (_, index) => ({ logicalZone: String(index + 1), physicalZone: `${name}-az${index + 1}` })) } : {}),
  }));
}

const inventoryFilterLength = 2048;

function inventoryFilter(filter, subscriptionScope = false) {
  if (filter === null) return {};
  if (filter.length > inventoryFilterLength) return null;
  const wanted = {};
  const normalize = value => value.replace(/%2f/gi, '/').toLowerCase();
  let rest = filter.trim();
  function take(pattern) {
    const match = pattern.exec(rest);
    if (match) rest = rest.slice(match[0].length);
    return match;
  }
  do {
    if (subscriptionScope && take(/^\(\s*/)) {
      if (wanted.resourcetype !== undefined) return null;
      const types = new Set();
      let clauses = 0;
      do {
        const type = take(/^resourceType\s+eq\s+'([^']*)'/i);
        if (!type) return null;
        types.add(normalize(type[1]));
        clauses++;
      } while (take(/^\s+or\s+/i));
      if (clauses < 2 || !take(/^\s*\)/)) return null;
      wanted.types = wanted.types ? wanted.types.intersection(types) : types;
    } else {
      const clause = take(/^(resourceType|resourceGroup|name)\s+eq\s+'([^']*)'/i);
      if (!clause || (!subscriptionScope && /\s+and\s+/i.test(clause[2]))) return null;
      const field = clause[1].toLowerCase();
      if (field === 'resourcetype' && wanted.types) return null;
      wanted[field] = normalize(clause[2]);
    }
  } while (take(/^\s+and\s+/i));
  return rest ? null : wanted;
}

function webStackCatalog(kind) {
  if (!stackCatalogs.has(kind)) {
    const file = kind === 'webappstacks' ? 'web-app-stacks.json' : 'function-app-stacks.json';
    stackCatalogs.set(kind, JSON.parse(readFileSync(new URL(`./data/${file}`, import.meta.url), 'utf8')).value);
  }
  return stackCatalogs.get(kind);
}

// The physical regions, in the shape Azure lists them (api-version 2025-05-01). The capability list is shortened.
function webGeoRegions(subscriptionId) {
  return physicalRegions().map(({ displayName: name, name: short }) => ({
    id: `/subscriptions/${subscriptionId}/providers/Microsoft.Web/geoRegions/${name}`, name, type: 'Microsoft.Web/geoRegions',
    properties: { name, description: null, displayName: name, sortOrder: 2147483647, isContinental: false, isActiveBackupEnabled: false,
      orgDomain: 'PUBLIC;FUNCTIONS;DYNAMIC;LINUX;LINUXDYNAMIC;ELASTICPREMIUM;ELASTICLINUX;LINUXV3;LINUXP0V3', regionalConstraintLevel: 0,
      subDomains: `${short}-01.azurewebsites.net`, zoneRedundantConstraintLevel: 0 },
  }));
}

// Shape of a subscription as Azure lists it (captured with api-version 2022-12-01).
function localSubscription(subscriptionId) {
  return {
    id: `/subscriptions/${subscriptionId}`,
    authorizationSource: 'RoleBased',
    managedByTenants: [],
    subscriptionId,
    tenantId: localIdentity.tenantId,
    displayName: 'GlobalStack Local Subscription',
    state: 'Enabled',
    subscriptionPolicies: { locationPlacementId: 'Public_2014-09-01', quotaId: 'PayAsYouGo_2014-09-01', spendingLimit: 'Off' },
  };
}

function missingApiVersion(res) {
  return sendError(res, 400, 'MissingApiVersionParameter', 'The api-version query parameter (?api-version=) is required for all requests.', [
    {
      code: 'GlobalStackStrictAzureSurface',
      message: 'GlobalStack rejects incomplete ARM-shaped requests instead of inventing a successful response.',
    },
  ]);
}

/** The error for a new resource group whose name Azure does not allow, or null. */
function resourceGroupNameError(name) {
  return /^[\p{L}\p{Nd}_().-]{0,89}[\p{L}\p{Nd}_()-]$/u.test(name) ? null : envelopedError(400, 'InvalidResourceGroupName',
    `The resource group name '${name}' is invalid. It must have 1 to 90 letters, digits, underscores, parentheses, hyphens or periods, and must not end with a period.`);
}

export function createArmServer({ registryHostHandler = null, storageHostHandler = null, keyVaultHostHandler = null, digitalTwinsHostHandler = null, ...options } = {}) {
  const arm = createArmRequestHandler(options);
  // Storage and Key Vault hostnames under a local suffix share this port, so one TLS proxy in front of it covers them all.
  // Key Vault is asked first: `<vault>.vault.localhost` also has the `<account>.<service>.localhost` shape of a storage host.
  const handler = registryHostHandler || storageHostHandler || keyVaultHostHandler || digitalTwinsHostHandler
    ? (req, res) => {
      const hosted = registryHostHandler?.(req) ?? keyVaultHostHandler?.(req) ?? storageHostHandler?.(req) ?? digitalTwinsHostHandler?.(req);
      // Whoever records the request must not read its path as a management operation: another service answers it.
      if (hosted) req.answeredByHostedService = true;
      return (hosted ?? arm)(req, res);
    } : arm;
  return createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, withHostAllowlist(handler));
}

export function startArmServer({
  port = Number(process.env.GLOBALSTACK_ARM_PORT ?? 4770),
  host = process.env.GLOBALSTACK_ARM_HOST ?? '127.0.0.1',
} = {}) {
  const server = createArmServer();
  server.listen(port, host, () => {
    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    console.log(`GlobalStack Azure ARM facade listening on http://${host}:${actualPort}`);
  });
  return server;
}
