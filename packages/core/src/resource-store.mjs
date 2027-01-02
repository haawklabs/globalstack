import { isDeepStrictEqual } from 'node:util';
import { GroupInventory, TypedInventory, storeOwnedResource } from './group-inventory.mjs';
import { createHash } from 'node:crypto';
import { fixedClock, systemClock, systemRandom } from './world-sources.mjs';
import { capabilityForResourceType } from './azure-tier1-capabilities.mjs';
import { canonicalProviderRoute, canonicalResourceId } from './resource-type-names.mjs';
import { systemTopicSubscriptionDefaults } from './event-grid-storage-contract.mjs';
import { RecordMeter, StoreRefusal, checkTags, recordBytes } from './stored-records.mjs';
import { linkedProperties, registryHost, withoutLinkedProperties } from './linked-properties.mjs';
import { withoutTrailing } from './trim-run.mjs';
import { keyHash, secretMatcher } from './local-keys.mjs';

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function nowIso() {
  return new Date().toISOString();
}

function deterministicGuid(seed) {
  const hex = createHash('sha256').update(seed).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function normalizeResourceGroupId(subscriptionId, resourceGroupName) {
  return `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroupName}`;
}

function normalizeResourceId(subscriptionId, resourceGroupName, providerNamespace, typePath, scopeId = null) {
  const scopePrefix = scopeId
    ? String(scopeId).replace(/\/$/, '')
    : normalizeResourceGroupId(subscriptionId, resourceGroupName);
  return `${scopePrefix}/providers/${providerNamespace}/${typePath}`;
}

const planTiers = [[/^Y1$/, 'Dynamic', 'Y'], [/^F1$/, 'Free', 'F'], [/^D1$/, 'Shared', 'D'], [/^B[1-3]$/, 'Basic', 'B'], [/^S[1-3]$/, 'Standard', 'S'],
  [/^P[1-3]$/, 'Premium', 'P'], [/^P[1-3]v2$/, 'PremiumV2', 'Pv2'], [/^P0v3$/, 'Premium0V3', 'Pv3'], [/^P[1-3]v3$/, 'PremiumV3', 'Pv3'],
  [/^EP[1-3]$/, 'ElasticPremium', 'EP'], [/^FC1$/, 'FlexConsumption', 'FC']];

// Azure reads plan SKU names and tiers without regard to case and reports them in one spelling, with size and family filled in.
function canonicalPlanSku(sku) {
  if (typeof sku?.name !== 'string') return sku;
  const name = sku.name.toUpperCase().replace(/V(\d)$/, 'v$1');
  const known = planTiers.find(([pattern]) => pattern.test(name));
  return known ? { ...sku, name, tier: known[1], size: name, family: known[2] } : sku;
}

export function publicDeployment({ templateJson, ...record }) {
  return deepClone(record);
}

function normalizeDeploymentId(subscriptionId, resourceGroupName, deploymentName) {
  const scope = resourceGroupName
    ? `${normalizeResourceGroupId(subscriptionId, resourceGroupName)}/providers`
    : `/subscriptions/${subscriptionId}/providers`;
  return `${scope}/Microsoft.Resources/deployments/${deploymentName}`;
}

// Azure reports an account's regions four ways: locations, readLocations, writeLocations and failoverPolicies.
function cosmosAccountLocations(accountName, requested, accountLocation) {
  const regions = (Array.isArray(requested) && requested.length ? requested : [{ locationName: accountLocation, failoverPriority: 0 }])
    .map((region, index) => {
      const slug = String(region.locationName ?? accountLocation ?? '').replace(/\s+/g, '').toLowerCase();
      return { id: `${accountName}-${slug}`, locationName: region.locationName ?? accountLocation,
        documentEndpoint: `https://${accountName}-${slug}.documents.azure.com:443/`, provisioningState: 'Succeeded',
        failoverPriority: region.failoverPriority ?? index, isZoneRedundant: region.isZoneRedundant ?? false };
    });
  const writers = regions.filter(region => region.failoverPriority === 0);
  return { locations: regions, readLocations: regions, writeLocations: writers.length ? writers : regions.slice(0, 1),
    failoverPolicies: regions.map(({ id, locationName, failoverPriority }) => ({ id, locationName, failoverPriority })) };
}

function withoutProvisioningState({ provisioningState, ...properties } = {}) {
  return properties;
}

function subnetInput(properties = {}, existing = {}) {
  const result = { ...properties };
  if (result.addressPrefix) delete result.addressPrefixes;
  for (const key of ['ipConfigurations', 'privateEndpoints', 'applicationGatewayIpConfigurations', 'resourceNavigationLinks', 'serviceAssociationLinks']) {
    if (Object.hasOwn(existing, key)) result[key] = existing[key];
    else delete result[key];
  }
  for (const key of ['natGateway', 'networkSecurityGroup', 'routeTable', 'serviceEndpoints']) {
    if (result[key] === null) delete result[key];
  }
  return result;
}

// These are stored only in the form they are used in.
const checkedSubnetProperties = new Set(['addressPrefix', 'addressPrefixes', 'delegations', 'serviceEndpoints', 'serviceEndpointPolicies', 'routeTable',
  'networkSecurityGroup', 'natGateway', 'ipConfigurations', 'applicationGatewayIpConfigurations']);

function normalizeInlineSubnetProperties(subnet = {}) {
  const { name: _name, subnetName, id, type, etag, tags, ...flat } = subnet;
  const properties = subnet.properties ?? flat;
  return {
    ...deepClone(Object.fromEntries(Object.entries(properties).filter(([name]) => !checkedSubnetProperties.has(name)))),
    ...(properties.addressPrefix ? { addressPrefix: properties.addressPrefix } : {}),
    ...(Array.isArray(properties.addressPrefixes) ? { addressPrefixes: deepClone(properties.addressPrefixes) } : {}),
    ...(Array.isArray(properties.delegations) ? { delegations: deepClone(properties.delegations) } : {}),
    ...(Array.isArray(properties.serviceEndpoints) ? { serviceEndpoints: deepClone(properties.serviceEndpoints) } : {}),
    ...(Array.isArray(properties.serviceEndpointPolicies)
      ? { serviceEndpointPolicies: deepClone(properties.serviceEndpointPolicies) }
      : {}),
    ...(properties.routeTable ? { routeTable: deepClone(properties.routeTable) } : {}),
    ...(properties.networkSecurityGroup ? { networkSecurityGroup: deepClone(properties.networkSecurityGroup) } : {}),
    ...(properties.natGateway ? { natGateway: deepClone(properties.natGateway) } : {}),
  };
}

function emulationDepth(capability) {
  if (!capability) return 'unsupported';
  if (capability.cloudValidated) return 'cloud-validated';
  if (capability.primaryModes.includes('official-emulator')) return 'official-emulator-backed-local';
  if (capability.backingEngines?.length) return 'local-runtime-backed';
  return 'metadata-only-control-plane';
}

function lifecycleStateFor(resource) {
  return resource?.globalstack?.lifecycleState ?? null;
}

// A write over a resource whose provisioning failed starts from its stored values without the failure, so
// the failed state and its error are not carried into the new write.
function withoutFailedProvisioning(resource, now) {
  const lifecycleState = lifecycleStateFor(resource);
  // A failure that is still pending stays pending: its operation will report Failed, and so must the resource.
  if (lifecycleState?.terminalStatus !== 'Failed' || lifecycleState.heldUntil > now) return resource;
  const { lifecycleState: _failed, ...globalstack } = resource.globalstack;
  const { error: _error, provisioningState: _state, ...properties } = resource.properties ?? {};
  if (resource.type === 'Microsoft.ServiceBus/namespaces') delete properties.status;
  if (resource.type === 'Microsoft.Web/sites') delete properties.state;
  if (Array.isArray(properties.agentPoolProfiles)) {
    properties.agentPoolProfiles = properties.agentPoolProfiles.map(({ provisioningState: _pool, ...pool }) => pool);
  }
  return { ...resource, properties, globalstack };
}

function asyncLifecycleSequence(type) {
  if (type === 'Microsoft.Storage/storageAccounts') return ['Creating', 'ResolvingDns', 'Succeeded'];
  if (type === 'Microsoft.ServiceBus/namespaces') return ['Creating', 'Activating', 'Succeeded'];
  if (type === 'Microsoft.ApiManagement/service') return ['Creating', 'Activating', 'Succeeded'];
  if (type === 'Microsoft.Cache/redis') return ['Creating', 'Provisioning', 'Succeeded'];
  if (type === 'Microsoft.Web/serverfarms') return ['Creating', 'Ready', 'Succeeded'];
  if (type === 'Microsoft.Web/sites') return ['Creating', 'Starting', 'Succeeded'];
  if (type === 'Microsoft.ContainerService/managedClusters') return ['Creating', 'Reconciling', 'Succeeded'];
  if (type === 'Microsoft.DocumentDB/databaseAccounts') return ['Creating', 'Online', 'Succeeded'];
  if (type === 'Microsoft.Network/privateDnsZones') return ['Creating', 'Succeeded'];
  return null;
}

function aksDeferredProvisioningError(type, body = {}) {
  if (type !== 'Microsoft.ContainerService/managedClusters') return null;
  const networkPlugin = body.properties?.networkProfile?.networkPlugin;
  if (!networkPlugin || ['azure', 'kubenet'].includes(networkPlugin)) return null;
  return {
    code: 'InvalidParameter',
    message: 'AKS networkProfile.networkPlugin must be azure or kubenet when provided.',
    target: 'networkProfile.networkPlugin',
  };
}

function apiManagementGatewayUrl(name) {
  return `https://${name}.azure-api.net`;
}

function eventGridTopicHostname(name, location) {
  return `${name}.${location ?? 'global'}-1.eventgrid.azure.net`;
}

function eventGridTopicEndpoint(name, location) {
  return `https://${eventGridTopicHostname(name, location)}/api/events`;
}

function eventHubNamespaceEndpoint(name) {
  return `https://${name}.servicebus.windows.net:443/`;
}

function serviceBusNamespacePrimaryKey(id, keyName) {
  return keyHash()
    .update(`globalstack:servicebus:${keyName}:primary:${id.toLowerCase()}`)
    .digest('base64');
}

function serviceBusNamespaceSecondaryKey(id, keyName) {
  return keyHash()
    .update(`globalstack:servicebus:${keyName}:secondary:${id.toLowerCase()}`)
    .digest('base64');
}

function eventGridTopicKey(id, slot) {
  return keyHash()
    .update(`globalstack:event-grid:${slot}:${id.toLowerCase()}`)
    .digest('base64url');
}

// Search admin and query keys are 52 uppercase alphanumerics, like Azure's; generation changes on regeneration.
function searchKey(id, slot, generation) {
  return keyHash().update(`globalstack:search:${slot}:${generation}:${id.toLowerCase()}`).digest('hex').toUpperCase().slice(0, 52);
}

export function cognitiveServicesAccountKey(id, slot) {
  return keyHash().update(`globalstack:cognitive-services:${slot}:${id.toLowerCase()}`).digest('hex');
}

function storageAccountKey(id, slot) {
  return keyHash()
    .update(`globalstack:storage:${slot}:${id.toLowerCase()}`)
    .digest('base64');
}

// The listKeys result for a resource ID, in the shape of the matching POST route. Keys derive from the ID alone,
// so a template can read them before the resource is stored. Returns null for types without a key route.
export function listKeysResultForResourceId(resourceId, { at = nowIso() } = {}) {
  const id = withoutTrailing(String(resourceId ?? ''), '/');
  const path = id.replace(/^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+/i, '');
  const match = /\/providers\/([^/]+)\/(.+)$/i.exec(path);
  if (!match) return null;
  const namespace = match[1].toLowerCase();
  const parts = match[2].split('/');
  const types = parts.filter((_, index) => index % 2 === 0).map(part => part.toLowerCase()).join('/');
  if (namespace === 'microsoft.operationalinsights' && types === 'workspaces') {
    return {
      primarySharedKey: operationalInsightsWorkspaceSharedKey(id, 'primary'),
      secondarySharedKey: operationalInsightsWorkspaceSharedKey(id, 'secondary'),
    };
  }
  if (namespace === 'microsoft.storage' && types === 'storageaccounts') {
    return { keys: ['key1', 'key2'].map(keyName => ({ keyName, permissions: 'FULL', value: storageAccountKey(id, keyName), creationTime: at })) };
  }
  if (namespace === 'microsoft.eventhub' && types === 'namespaces/authorizationrules') {
    const namespaceId = id.split('/').slice(0, -2).join('/');
    const keyName = parts.at(-1);
    const key = slot => keyHash().update(`${namespaceId.toLowerCase()}|${keyName}|${slot}`).digest('base64');
    const primaryKey = key('primary'), secondaryKey = key('secondary');
    const prefix = `Endpoint=sb://${parts[1]}.servicebus.windows.net/;SharedAccessKeyName=${keyName};SharedAccessKey=`;
    return { keyName, primaryKey, secondaryKey, primaryConnectionString: prefix + primaryKey, secondaryConnectionString: prefix + secondaryKey };
  }
  const hubRule = namespace === 'microsoft.eventhub' && types === 'namespaces/eventhubs/authorizationrules';
  const busRule = namespace === 'microsoft.servicebus'
    && ['namespaces/authorizationrules', 'namespaces/queues/authorizationrules', 'namespaces/topics/authorizationrules'].includes(types);
  if (hubRule || busRule) {
    const namespaceId = id.split('/').slice(0, -2).join('/');
    const keyName = parts.at(-1);
    const entity = parts.length === 6 ? `;EntityPath=${parts[3]}` : '';
    const endpoint = `sb://${parts[1]}.servicebus.windows.net/`;
    const primaryKey = serviceBusNamespacePrimaryKey(namespaceId, keyName);
    const secondaryKey = serviceBusNamespaceSecondaryKey(namespaceId, keyName);
    return {
      keyName, primaryKey, secondaryKey,
      primaryConnectionString: `Endpoint=${endpoint};SharedAccessKeyName=${keyName};SharedAccessKey=${primaryKey}${entity}`,
      secondaryConnectionString: `Endpoint=${endpoint};SharedAccessKeyName=${keyName};SharedAccessKey=${secondaryKey}${entity}`,
      aliasPrimaryConnectionString: '', aliasSecondaryConnectionString: '',
    };
  }
  if (namespace === 'microsoft.eventgrid' && types === 'topics') {
    return { key1: eventGridTopicKey(id, 'key1'), key2: eventGridTopicKey(id, 'key2') };
  }
  if (namespace === 'microsoft.cognitiveservices' && types === 'accounts') {
    return { key1: cognitiveServicesAccountKey(id, 'key1'), key2: cognitiveServicesAccountKey(id, 'key2') };
  }
  if (namespace === 'microsoft.documentdb' && types === 'databaseaccounts') return cosmosAccountKeys(id);
  return null;
}

// Cosmos DB account keys are 64 random bytes in base64.
function cosmosAccountKeys(id) {
  const key = slot => keyHash('sha512').update(`globalstack:cosmos:${slot}:${id.toLowerCase()}`).digest('base64');
  return { primaryMasterKey: key('primary'), secondaryMasterKey: key('secondary'),
    primaryReadonlyMasterKey: key('primary-readonly'), secondaryReadonlyMasterKey: key('secondary-readonly') };
}

function containerRegistryPassword(id, slot) {
  const text = ['a', 'b'].map(part => keyHash('sha512').update(`globalstack:container-registry:${slot}:${part}:${id.toLowerCase()}`).digest('base64')).join('');
  return text.replace(/[^A-Za-z0-9]/g, '').slice(0, 84);
}

// The result of a list* POST action other than listKeys for a resource ID, in the shape of the matching route.
// Values derive from the ID alone, like listKeysResultForResourceId. options.kind is the Cosmos DB account kind.
// Returns null for unsupported actions.
export function listActionResultForResourceId(resourceId, action, options = {}) {
  const id = withoutTrailing(String(resourceId ?? ''), '/');
  const match = /\/providers\/([^/]+)\/([^/]+)\/([^/]+)$/i.exec(id);
  if (!match) return null;
  const type = `${match[1]}/${match[2]}`.toLowerCase(), name = match[3], verb = String(action).toLowerCase();
  if (verb === 'listkeys') return listKeysResultForResourceId(id, options.at ? { at: options.at } : {});
  if (type === 'microsoft.containerregistry/registries' && verb === 'listcredentials') {
    return { username: name, passwords: ['password', 'password2'].map(slot => ({ name: slot, value: containerRegistryPassword(id, slot) })) };
  }
  if (type !== 'microsoft.documentdb/databaseaccounts') return null;
  const keys = cosmosAccountKeys(id);
  if (verb === 'readonlykeys') return { primaryReadonlyMasterKey: keys.primaryReadonlyMasterKey, secondaryReadonlyMasterKey: keys.secondaryReadonlyMasterKey };
  if (verb !== 'listconnectionstrings') return null;
  const mongo = String(options.kind ?? '').toLowerCase() === 'mongodb';
  const host = name.toLowerCase();
  const slots = [['Primary', 'Primary', keys.primaryMasterKey], ['Secondary', 'Secondary', keys.secondaryMasterKey],
    ['Primary Read-Only', 'PrimaryReadonly', keys.primaryReadonlyMasterKey], ['Secondary Read-Only', 'SecondaryReadonly', keys.secondaryReadonlyMasterKey]];
  return { connectionStrings: slots.map(([label, keyKind, key]) => ({
    connectionString: mongo
      ? `mongodb://${host}:${key}@${host}.mongo.cosmos.azure.com:10255/?ssl=true&replicaSet=globaldb&retrywrites=false&maxIdleTimeMS=120000&appName=@${host}@`
      : `AccountEndpoint=${cosmosDocumentEndpoint(host)};AccountKey=${key};`,
    description: `${label} ${mongo ? 'MongoDB' : 'SQL'} Connection String`, keyKind, type: mongo ? 'MongoDB' : 'Sql',
  })) };
}

function appInsightsAppId(id) {
  return createHash('sha256')
    .update(`globalstack:appinsights:app:${id.toLowerCase()}`)
    .digest('hex')
    .slice(0, 32);
}

function appInsightsInstrumentationKey(id) {
  const digest = createHash('sha256')
    .update(`globalstack:appinsights:ikey:${id.toLowerCase()}`)
    .digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
}

function appInsightsConnectionString(id, location = 'global') {
  const instrumentationKey = appInsightsInstrumentationKey(id);
  const appId = appInsightsAppId(id);
  // A local ingestion endpoint makes the connection string usable by SDKs without Azure host mapping.
  const local = process.env.GLOBALSTACK_APP_INSIGHTS_INGESTION_ENDPOINT?.replace(/\/?$/, '/');
  if (local) return `InstrumentationKey=${instrumentationKey};IngestionEndpoint=${local};LiveEndpoint=${local};ApplicationId=${appId}`;
  return `InstrumentationKey=${instrumentationKey};IngestionEndpoint=https://${location}.in.applicationinsights.azure.com/;LiveEndpoint=https://${location}.livediagnostics.monitor.azure.com/;ApplicationId=${appId}`;
}

function operationalInsightsWorkspaceCustomerId(id) {
  return deterministicGuid(`globalstack:operationalinsights:customer:${id.toLowerCase()}`);
}

function operationalInsightsWorkspaceSharedKey(id, slot) {
  return keyHash()
    .update(`globalstack:operationalinsights:${slot}:${id.toLowerCase()}`)
    .digest('base64');
}

function functionAppHostName(name) {
  return `${name}.azurewebsites.net`;
}

function iotHubHostName(name) {
  return `${name}.azure-devices.net`;
}

function keyVaultUri(name) {
  return `https://${name}.vault.azure.net/`;
}

const sqlDtu = {
  Basic: { Basic: 5 },
  Standard: { S0: 10, S1: 20, S2: 50, S3: 100, S4: 200, S6: 400, S7: 800, S9: 1600, S12: 3000 },
  Premium: { P1: 125, P2: 250, P4: 500, P6: 1000, P11: 1750, P15: 4000 },
};

// Azure answers the tier name and capacity of a sku and keeps the service objective, for example S0 or GP_Gen5_2, beside it.
function sqlDatabaseSku(sku) {
  const { name, capacity } = sku;
  if (typeof name !== 'string') return { objective: name ?? 'GP_S_Gen5_2', sku };
  for (const [tier, objectives] of Object.entries(sqlDtu)) {
    if (Object.hasOwn(objectives, name)) return { objective: name, sku: { ...sku, name: tier, tier, capacity: objectives[name] } };
    const objective = name === tier && Object.keys(objectives).find(key => objectives[key] === capacity);
    if (objective) return { objective, sku: { ...sku, tier } };
  }
  const [, base, prefix, size] = /^((GP_S|GP|BC|HS)_Gen5)(?:_([1-9][0-9]*))?$/.exec(name) ?? [];
  const vCores = size ? Number(size) : capacity;
  if (base && Number.isInteger(vCores) && vCores > 0 && vCores < 1000) {
    const tier = { BC: 'BusinessCritical', HS: 'Hyperscale' }[prefix] ?? 'GeneralPurpose';
    return { objective: `${base}_${vCores}`, sku: { ...sku, name: base, tier, family: 'Gen5', capacity: vCores } };
  }
  return { objective: name, sku };
}

function sqlDatabaseProperties(body, existing, { at, random }) {
  const { sku, objective } = sqlDatabaseSku(body.sku ?? existing?.sku ?? {});
  const serverless = /^GP_S_/i.test(sku.name ?? '');
  return {
    status: 'Online',
    collation: body.properties?.collation ?? existing?.properties?.collation ?? 'SQL_Latin1_General_CP1_CI_AS',
    currentServiceObjectiveName: objective,
    requestedServiceObjectiveName: objective,
    currentSku: sku,
    databaseId: existing?.properties?.databaseId ?? random.uuid(),
    creationDate: existing?.properties?.creationDate ?? at,
    ...(serverless ? {
      autoPauseDelay: body.properties?.autoPauseDelay ?? existing?.properties?.autoPauseDelay ?? 60,
      minCapacity: body.properties?.minCapacity ?? existing?.properties?.minCapacity ?? 0.5,
    } : {}),
  };
}

function postgresqlFullyQualifiedDomainName(name) {
  return `${name}.postgres.database.azure.com`;
}

function mysqlFullyQualifiedDomainName(name) {
  return `${name}.mysql.database.azure.com`;
}

function cosmosDocumentEndpoint(name) {
  return `https://${name}.documents.azure.com:443/`;
}

function digitalTwinsHostName(name, location = 'global') {
  return `${name}.api.${String(location).toLowerCase().replace(/\s+/g, '')}.digitaltwins.azure.net`;
}

function searchServiceEndpoint(name) {
  return `https://${name}.search.windows.net`;
}

// Endpoint shapes captured from Azure on 2026-11-18 for OpenAI and ContentSafety accounts.
function cognitiveServicesEndpoints(kind, subdomain) {
  if (String(kind).toLowerCase() === 'openai') {
    const endpoint = `https://${subdomain}.openai.azure.com/`;
    return { endpoint, endpoints: { 'OpenAI Language Model Instance API': endpoint, 'OpenAI Moderations API': endpoint } };
  }
  const endpoint = `https://${subdomain}.cognitiveservices.azure.com/`;
  return { endpoint, endpoints: String(kind).toLowerCase() === 'contentsafety' ? { 'Content Safety': endpoint, Container: endpoint } : { [kind]: endpoint } };
}

function redisHostName(name) {
  return `${name}.redis.cache.windows.net`;
}

function publicIpAddress(id) {
  const digest = createHash('sha256')
    .update(`globalstack:network:publicip:${id.toLowerCase()}`)
    .digest();
  return `20.${(digest[0] % 200) + 20}.${digest[1]}.${(digest[2] % 254) + 1}`;
}

function publicIpFqdn(label, location = 'eastus') {
  return `${label}.${location}.cloudapp.azure.com`;
}

function aksFqdn(name, location, dnsPrefix) {
  const digest = createHash('sha256')
    .update(`globalstack:aks:${name}:${location}:${dnsPrefix}`)
    .digest('hex')
    .slice(0, 8);
  return `${dnsPrefix}-${digest}.hcp.${location}.azmk8s.io`;
}

function aksPrivateFqdn(name, location, dnsPrefix) {
  const digest = createHash('sha256')
    .update(`globalstack:aks:private:${name}:${location}:${dnsPrefix}`)
    .digest('hex')
    .slice(0, 8);
  return `${dnsPrefix}-${digest}.privatelink.${location}.azmk8s.io`;
}

export function aksKubeToken(resourceId, role = 'user', generation = 0) {
  const normalizedRole = role === 'admin' ? 'admin' : 'user';
  return keyHash()
    .update(`globalstack:aks:kube:${normalizedRole}:${Number(generation ?? 0)}:${String(resourceId ?? '').toLowerCase()}`)
    .digest('hex');
}

function aksNextNodeImageVersion(current = 'AKSUbuntu-2026.05.27') {
  const match = String(current ?? '').match(/^(.*?)(?:\.(\d+))?$/);
  const prefix = match?.[1] || 'AKSUbuntu-2026.05.27';
  const revision = Number(match?.[2] ?? 0) + 1;
  return `${prefix}.${revision}`;
}

function aksNodeResourceGroup(resourceGroupName, name, location) {
  return `MC_${resourceGroupName}_${name}_${location}`;
}

function materializeAksAgentPoolProfile(pool = {}, existingPool = {}, { clusterVersion = null } = {}) {
  const poolType = pool.type ?? existingPool.type ?? 'VirtualMachineScaleSets';
  return {
    ...existingPool,
    ...deepClone(pool),
    provisioningState: 'Succeeded',
    powerState: { code: 'Running' },
    type: poolType,
    mode: pool.mode ?? existingPool.mode ?? 'User',
    osType: pool.osType ?? existingPool.osType ?? 'Linux',
    enableAutoScaling: pool.enableAutoScaling ?? existingPool.enableAutoScaling ?? false,
    minCount: pool.minCount ?? existingPool.minCount ?? null,
    maxCount: pool.maxCount ?? existingPool.maxCount ?? null,
    orchestratorVersion: pool.orchestratorVersion ?? existingPool.orchestratorVersion ?? clusterVersion,
    nodeImageVersion: pool.nodeImageVersion ?? existingPool.nodeImageVersion ?? 'AKSUbuntu-2026.05.27',
  };
}

function materializeAksNetworkProfile(input = {}, existing = {}) {
  const networkPlugin = input.networkPlugin ?? existing.networkPlugin ?? 'kubenet';
  const serviceCidr = input.serviceCidr ?? input.serviceCIDR ?? existing.serviceCidr ?? '10.0.0.0/16';
  return {
    ...deepClone(existing),
    ...deepClone(input),
    networkPlugin,
    ...(input.networkPolicy ?? existing.networkPolicy ? { networkPolicy: input.networkPolicy ?? existing.networkPolicy } : {}),
    serviceCidr,
    dnsServiceIP: input.dnsServiceIP ?? existing.dnsServiceIP ?? '10.0.0.10',
    dockerBridgeCidr: input.dockerBridgeCidr ?? existing.dockerBridgeCidr ?? '172.17.0.1/16',
    loadBalancerSku: input.loadBalancerSku ?? existing.loadBalancerSku ?? 'standard',
  };
}

function materializeAksApiServerAccessProfile(input = {}, existing = {}) {
  const enablePrivateCluster = input.enablePrivateCluster ?? existing.enablePrivateCluster ?? false;
  const publicFqdnValue = input.enablePrivateClusterPublicFQDN ?? existing.enablePrivateClusterPublicFQDN;
  return {
    ...deepClone(existing),
    ...deepClone(input),
    enablePrivateCluster,
    ...(input.privateDNSZone ?? existing.privateDNSZone ? { privateDNSZone: input.privateDNSZone ?? existing.privateDNSZone } : {}),
    ...(publicFqdnValue !== undefined || enablePrivateCluster === true
      ? { enablePrivateClusterPublicFQDN: publicFqdnValue ?? true }
      : {}),
  };
}

function dnsNameServers(name) {
  const digest = createHash('sha256')
    .update(`globalstack:dns:${name}`)
    .digest('hex');
  return [0, 1, 2, 3].map(index => `ns${index + 1}-${digest.slice(index * 4, index * 4 + 4)}.azure-dns-${index + 1}.com.`);
}

function dnsRecordFqdn(typePath) {
  const parts = String(typePath ?? '').split('/');
  const zoneName = parts[1];
  const recordName = parts[3];
  if (!zoneName || !recordName) return undefined;
  const fqdn = recordName === '@' ? zoneName : `${recordName}.${zoneName}`;
  return fqdn.endsWith('.') ? fqdn : `${fqdn}.`;
}

function apiManagementIdentityFields(typePath) {
  const parts = String(typePath ?? '').split('/');
  if (parts[0] !== 'service' || !parts[1]) return {};
  const identifiers = {
    serviceName: parts[1],
  };

  for (let index = 2; index < parts.length; index += 2) {
    const segmentType = parts[index];
    const segmentName = parts[index + 1];
    if (!segmentType || !segmentName) break;
    if (segmentType === 'apis') identifiers.apiId = segmentName;
    if (segmentType === 'products') identifiers.productId = segmentName;
    if (segmentType === 'operations') identifiers.operationId = segmentName;
    if (segmentType === 'policies') identifiers.policyId = segmentName;
    if (segmentType === 'namedValues') identifiers.namedValueId = segmentName;
    if (segmentType === 'loggers') identifiers.loggerId = segmentName;
    if (segmentType === 'diagnostics') identifiers.diagnosticId = segmentName;
  }

  return identifiers;
}

function keyVaultChildVaultName(name) {
  return String(name ?? '').split('/')[0] ?? '';
}

function keyVaultSecretUri(name) {
  const [vaultName, secretName] = String(name ?? '').split('/');
  return `${keyVaultUri(vaultName)}secrets/${secretName}`;
}

function keyVaultKeyUri(name) {
  const [vaultName, keyName] = String(name ?? '').split('/');
  return `${keyVaultUri(vaultName)}keys/${keyName}`;
}

// A principal ID in a request could name another identity, so only the one the resource already has is kept.
function issuedIdentity(identity, existing, random) {
  if (!identity || typeof identity !== 'object') return identity;
  const { principalId: _sent, ...rest } = identity;
  return /systemassigned/i.test(rest.type) ? { ...rest, principalId: existing?.principalId ?? random.uuid() } : rest;
}

const configuredTenant = () => process.env.GLOBALSTACK_AZURE_TENANT_ID ?? process.env.ARM_TENANT_ID ?? process.env.AZURE_TENANT_ID
  ?? '00000000-0000-0000-0000-000000000000';

function materializeIdentity(identity, resourceId, existing) {
  if (!identity || typeof identity !== 'object') return identity;
  const type = String(identity.type ?? '');
  const includesSystemAssigned = type
    .split(',')
    .map(value => value.trim().toLowerCase())
    .includes('systemassigned');
  if (!includesSystemAssigned) return deepClone(identity);
  const principalId = identity.principalId ?? deterministicGuid(`${resourceId}:principalId`);
  // A principal stays in its tenant.
  const kept = existing?.principalId === principalId ? existing.tenantId : undefined;
  return { ...deepClone(identity), principalId, tenantId: kept ?? identity.tenantId ?? configuredTenant() };
}

function userAssignedIdentityProperties(existingProperties, random) {
  return {
    ...(existingProperties ?? {}),
    clientId: existingProperties?.clientId ?? random.uuid(),
    principalId: existingProperties?.principalId ?? random.uuid(),
    tenantId: existingProperties?.tenantId ?? configuredTenant(),
    provisioningState: existingProperties?.provisioningState ?? 'Succeeded',
  };
}

// Model the first successful retry in a 0, 10, 30, 60, 120 second ARM probe.
// Actual deletion latency varies. No timers may mutate a later episode.
const storageReuse = new Map([
  ['microsoft.storage/storageaccounts/blobservices/containers', { delay: 60000, code: 'ContainerOperationFailure' }],
  ['microsoft.storage/storageaccounts/queueservices/queues', { delay: 60000, code: 'QueueBeingDeleted' }],
  ['microsoft.storage/storageaccounts/tableservices/tables', { delay: 60000, code: 'TableBeingDeleted' }],
  ['microsoft.storage/storageaccounts/fileservices/shares', { delay: 30000, code: 'ShareBeingDeleted' }],
]);

const nonNullFields = fields => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null));

// The generic network types whose documented model has top-level zones.
export const zonalNetworkTypes = new Set(['Microsoft.Network/publicIPAddresses', 'Microsoft.Network/natGateways', 'Microsoft.Network/applicationGateways']);

// What a gateway answers for the settings that are not modelled.
export const gatewayDefaults = {
  vpnClientConfiguration: { vpnClientProtocols: ['OpenVPN', 'IkeV2'], vpnAuthenticationTypes: [], vpnClientRootCertificates: [],
    vpnClientRevokedCertificates: [], vngClientConnectionConfigurations: [], radiusServers: [], vpnClientIpsecPolicies: [] },
  virtualNetworkGatewayMigrationStatus: { state: 'None', phase: 'None', errorMessage: '' },
  natRules: [], virtualNetworkGatewayPolicyGroups: [],
};
export const gatewayFlags = ['activeActive', 'enableBgp', 'enablePrivateIpAddress', 'isMigrateToCSES', 'disableIPSecReplayProtection',
  'enableBgpRouteTranslationForNat', 'allowRemoteVnetTraffic', 'allowVirtualWanTraffic'];

export const balancerCollections = ['frontendIPConfigurations', 'backendAddressPools', 'loadBalancingRules',
  'probes', 'inboundNatRules', 'inboundNatPools', 'outboundRules'];

export function loadBalancerEntry(parentId, collection, entry) {
  if (typeof entry?.name !== 'string' || !entry.name) return entry;
  const id = parentId + '/' + collection + '/' + entry.name;
  if (collection !== 'backendAddressPools' && collection !== 'loadBalancingRules') return { ...entry, id };
  return { ...entry, id, type: 'Microsoft.Network/loadBalancers/' + collection,
    properties: { ...entry.properties, provisioningState: 'Succeeded' } };
}

export function appSecretMetadata(type, body, values, key) {
  if (/^Microsoft[.]ContainerRegistry\/registries\/webhooks$/i.test(type) && body?.properties) {
    const { serviceUri, customHeaders, ...properties } = body.properties;
    return { ...body, properties };
  }
  if (!/^Microsoft[.]App\/(containerApps|jobs)$/i.test(type)) return body;
  const configuration = body?.properties?.configuration;
  const entries = Array.isArray(configuration?.secrets) ? configuration.secrets : [];
  const secrets = entries.map(item => ({
    name: item?.name,
    ...(item?.keyVaultUrl != null && { keyVaultUrl: item.keyVaultUrl }),
    ...(item?.identity != null && { identity: item.identity }),
  }));
  if (values) {
    // Match repeated literals in order, even when an earlier value is replaced.
    const previous = Map.groupBy((values.get(key) ?? []).filter(item => !item.keyVaultUrl).reverse(), item => item.name);
    if (entries.length) values.set(key, secrets.map((secret, index) => {
      if (secret.keyVaultUrl) return secret;
      const prior = previous.get(secret.name)?.pop();
      return { name: secret.name, value: entries[index]?.value ?? prior?.value };
    }));
    else values.delete(key);
  }
  if (configuration?.secrets == null) return body;
  return { ...body, properties: { ...body.properties, configuration: { ...configuration, secrets } } };
}

export function vaultRetentionDays(properties) {
  const stored = properties?.softDeleteRetentionInDays;
  const days = typeof stored === 'object' ? 0 : Math.trunc(Number(stored));
  return days > 0 && days < 9e7 ? days : 90;
}

export class ResourceStore {
  #webGenerations = new Map();
  #groupLifetimes = new WeakMap();

  nowIso() {
    return new Date(this.clock.now()).toISOString();
  }

  monitorEtag(key, previous) {
    return `"${deterministicGuid(`${key}|${previous}|${this.random.uuid()}`)}"`;
  }

  webResourceGeneration(id) {
    const key = String(id).toLowerCase();
    return this.resources.has(key) ? this.#webGenerations.get(key) : undefined;
  }

  /** Gives every stored site and plan a new generation, as after a restart: nothing from before is still running. */
  resetWebGenerations() {
    this.#webGenerations.clear();
    for (const [key, resource] of this.resources) {
      if (['Microsoft.Web/sites', 'Microsoft.Web/serverfarms'].includes(resource.type)) this.#webGenerations.set(key, this.random.uuid());
    }
  }

  constructor({ indexGroups = false, subscriptionId = '00000000-0000-0000-0000-000000000000', clock = systemClock, random = systemRandom, maxRecordBytes = null, issueIdentities = false } = {}) {
    this.issueIdentities = issueIdentities;
    this.subscriptionId = subscriptionId;
    this.clock = clock;
    this.random = random;
    this.resourceGroups = new Map();
    this.resources = indexGroups ? new GroupInventory(indexGroups === 'auto') : new TypedInventory();
    this.deployments = new Map();
    this.deploymentOperations = new Map();
    // What the grader reads about each deployment beyond its record; see deployment-evidence.mjs.
    this.deploymentEvidence = null;
    this.asyncOperations = new Map();
    this.clearAsyncOperations();
    this.heldProvisioning = new Map();
    this.serviceKeys = new Map();
    this.searchKeys = new Map();
    this.registryWebhooks = new Map();
    this.registryWebhookEvents = new Map();
    this.daprSecrets = new Map();
    this.appSecrets = new Map();
    this.deletedVaults = new Map();
    // Public deleted-vault records must never serialize their recoverable contents.
    this.vaultRecovery = new WeakMap();
    // Whether a retention has ended since the last save.
    this.expired = false;
    this.deletedServices = new Map();
    this.storageDeletions = new Map();
    this.pendingTableCors = new Map();
    this.managementLocks = new Map();
    this.resourceTimes = new Map();
    this.calls = [];
    this.records = maxRecordBytes === null ? null
      : new RecordMeter([this.resourceGroups, this.resources, this.deployments, this.deploymentOperations, this.registryWebhooks, this.registryWebhookEvents], maxRecordBytes);
    for (const map of [this.#webGenerations, this.asyncOperations, this.heldProvisioning, this.searchKeys, this.serviceKeys, this.daprSecrets, this.appSecrets, this.deletedVaults, this.deletedServices, this.storageDeletions,
      this.pendingTableCors, this.managementLocks, this.resourceTimes]) this.records?.watch(map);
  }

  forkForPreview(copyExtra) {
    const fork = new ResourceStore({ subscriptionId: this.subscriptionId,
      clock: fixedClock(this.clock.now()), issueIdentities: this.issueIdentities, maxRecordBytes: this.records?.maxBytes });
    let count = 0, bytes = 0;
    function copy(from, to) {
      const entries = [];
      for (const [key, value] of from) {
        if (typeof value === 'function') {
          throw new StoreRefusal(409, 'GlobalStackWhatIfNotImplemented', 'Wait for pending resource deletions to finish before previewing.');
        }
        if (++count > 16384 || (bytes += recordBytes(value) + key.length * 2) > 64 * 1024 * 1024) {
          throw new StoreRefusal(413, 'GlobalStackWhatIfNotImplemented', 'Preview state exceeds 16,384 records or 64 MiB. Use a smaller local instance.');
        }
        if (value instanceof Map) {
          const nested = new Map();
          copy(value, nested);
          to.set(key, nested);
        } else entries.push([key, value]);
      }
      for (const [key, value] of structuredClone(entries)) to.set(key, value);
    }
    // References, policies and uniqueness checks can read outside the target group.
    fork.unrefused(() => {
      copy(this.#webGenerations, fork.#webGenerations);
      for (const field of ['resourceGroups', 'resources', 'deployments', 'deploymentOperations', 'heldProvisioning', 'resourceTimes',
        'storageDeletions', 'pendingTableCors', 'managementLocks', 'deletedVaults', 'deletedServices',
        'registryWebhooks', 'registryWebhookEvents', 'daprSecrets', 'appSecrets']) copy(this[field], fork[field]);
    });
    if (this.records) fork.records.used = this.records.used;
    copyExtra?.(fork, copy);
    fork.settleHeldProvisioning();
    return fork;
  }

  /** Called after a stored record was changed in place, which the maps do not see. The grader adds to it to record the write. */
  touch(record) { this.records?.recount(record); }

  /** Replaces fields of a stored record in place, and removes those given as undefined. Changes nothing when the store refuses them. */
  change(record, fields) {
    if (fields.tags) checkTags(record.type, fields.tags);
    this.records?.admit(record, fields);
    for (const [name, value] of Object.entries(fields)) if (value === undefined) delete record[name]; else record[name] = value;
    this.touch(record);
  }

  /** Runs work that ends before it returns, and takes back what it did to the store when a write is refused. */
  atomic(work) { return this.records ? this.records.atomic(work) : work(); }

  /** Runs a step that cannot be taken back: now, or in `atomic` once its work is kept. */
  onceKept(step) { if (this.records) this.records.onceKept(step); else step(); }

  /** Runs work whose writes count toward the limit and are never refused. */
  unrefused(work) { return this.records ? this.records.unrefused(work) : work(); }

  /** Called after records were removed. The policy engine replaces it to drop what was assigned at their scopes. */
  scopeRemoved() {}

  /**
   * Remembers the request that is being answered, for work that is left for a later one. The returned function runs that
   * work, and the grader, which replaces this, charges it to the request; with `background`, to no request.
   */
  charge(_background = false) { return work => work(); }

  recordCall(call) {
    this.calls.push({
      ...call,
      observedAt: this.nowIso(),
    });
    if (this.calls.length > 1000) this.calls.shift();
  }

  groupLifetime(key) {
    const group = this.resourceGroups.get(key);
    if (!group) return undefined;
    if (!this.#groupLifetimes.has(group)) this.#groupLifetimes.set(group, Symbol());
    return this.#groupLifetimes.get(group);
  }

  putResourceGroup(subscriptionId, name, body = {}) {
    if (body.tags) checkTags('Microsoft.Resources/resourceGroups', body.tags);
    const id = normalizeResourceGroupId(subscriptionId, name);
    const existing = this.resourceGroups.get(id.toLowerCase());
    const resourceGroup = {
      id,
      name,
      type: 'Microsoft.Resources/resourceGroups',
      location: body.location ?? existing?.location ?? 'eastus',
      tags: body.tags ?? existing?.tags ?? {},
      properties: {
        provisioningState: 'Succeeded',
      },
      globalstack: {
        supportLevel: 'globalstack-facade',
        capabilityId: 'resource-groups',
        emulationDepth: 'metadata-only-control-plane',
        realAzureApiComplete: false,
        cloudValidated: false,
      },
    };
    const lifetime = existing && this.#groupLifetimes.get(existing);
    if (lifetime) this.#groupLifetimes.set(resourceGroup, lifetime);
    this.resourceGroups.set(id.toLowerCase(), resourceGroup);
    return { resourceGroup: deepClone(resourceGroup), created: !existing };
  }

  getResourceGroup(subscriptionId, name) {
    const id = normalizeResourceGroupId(subscriptionId, name);
    const resourceGroup = this.resourceGroups.get(id.toLowerCase());
    return resourceGroup ? deepClone(resourceGroup) : null;
  }

  listResourceGroups(subscriptionId) {
    const prefix = `/subscriptions/${subscriptionId}/resourcegroups/`;
    return [...this.resourceGroups.values()]
      .filter(item => item.id.toLowerCase().startsWith(prefix))
      .map(deepClone);
  }

  /** Drops a record with what is kept beside it under the same key. */
  #removeResource(key) {
    for (const map of [this.resources, this.#webGenerations, this.searchKeys, this.serviceKeys, this.registryWebhooks, this.registryWebhookEvents, this.daprSecrets, this.appSecrets, this.resourceTimes, this.heldProvisioning]) map.delete(key);
  }

  #removeInlineChildren(removed) {
    if (!removed.size) return;
    for (const key of removed) this.#removeResource(key);
    for (const id of this.managementLocks.keys()) {
      const suffix = id.lastIndexOf('/providers/microsoft.authorization/locks/');
      if (suffix > 0 && removed.has(id.slice(0, suffix))) this.managementLocks.delete(id);
    }
  }

  deleteResourceGroup(subscriptionId, name) {
    const id = normalizeResourceGroupId(subscriptionId, name);
    const key = id.toLowerCase();
    const existed = this.resourceGroups.delete(key);
    this.#forgetStorageChildren(key);
    const keys = this.resources instanceof GroupInventory ? this.resources.groupKeys(`${key}/providers/`) : null;
    for (const resourceId of keys ?? [...this.resources.keys()]) {
      if (resourceId.startsWith(`${key}/providers/`)) this.#removeResource(resourceId);
    }
    for (const deploymentId of [...this.deployments.keys()]) {
      if (deploymentId.startsWith(`${key}/providers/microsoft.resources/deployments/`)) {
        this.deployments.delete(deploymentId);
        this.deploymentOperations.delete(deploymentId);
        this.deploymentEvidence?.delete(deploymentId);
      }
    }
    this.onceKept(() => this.scopeRemoved());
    return existed;
  }

  putDeployment({ subscriptionId, resourceGroupName = null, deploymentName, body }) {
    const id = normalizeDeploymentId(subscriptionId, resourceGroupName, deploymentName);
    const deployment = {
      ...deepClone(body),
      id,
      name: deploymentName,
      type: 'Microsoft.Resources/deployments',
    };
    this.deployments.set(id.toLowerCase(), deployment);
    this.deploymentEvidence?.delete(id.toLowerCase());
    return publicDeployment(deployment);
  }

  getDeployment({ subscriptionId, resourceGroupName = null, deploymentName }) {
    const id = normalizeDeploymentId(subscriptionId, resourceGroupName, deploymentName);
    const deployment = this.deployments.get(id.toLowerCase());
    return deployment ? publicDeployment(deployment) : null;
  }

  getDeploymentTemplate({ subscriptionId, resourceGroupName, deploymentName }) {
    const id = normalizeDeploymentId(subscriptionId, resourceGroupName, deploymentName);
    const json = this.deployments.get(id.toLowerCase())?.templateJson;
    return json && JSON.parse(json);
  }

  putDeploymentOperations({ subscriptionId, resourceGroupName = null, deploymentName, operations }) {
    const id = normalizeDeploymentId(subscriptionId, resourceGroupName, deploymentName);
    this.deploymentOperations.set(id.toLowerCase(), deepClone(operations));
  }

  listDeploymentOperations({ subscriptionId, resourceGroupName = null, deploymentName }) {
    const id = normalizeDeploymentId(subscriptionId, resourceGroupName, deploymentName);
    return deepClone(this.deploymentOperations.get(id.toLowerCase()) ?? []);
  }

  deleteDeployment({ subscriptionId, resourceGroupName = null, deploymentName }) {
    const id = normalizeDeploymentId(subscriptionId, resourceGroupName, deploymentName);
    this.deploymentOperations.delete(id.toLowerCase());
    this.deploymentEvidence?.delete(id.toLowerCase());
    return this.deployments.delete(id.toLowerCase());
  }

  // recoverFailedProvisioning is for a write a caller makes of the whole resource; an internal partial write leaves a failed state as it is.
  putResource(request) { return this.atomic(() => this.#putResource(request)); }

  #putResource({ secondaryLocation, tableCorsWrite = false, subscriptionId, resourceGroupName, providerNamespace, typePath, scopeId = null, body = {}, apiVersion, capability, recoverFailedProvisioning = false, provisioningError = null, createSequence = undefined }) {
    // Whatever a caller passes, a record is stored under the listed spelling of its type.
    ({ providerNamespace, typePath } = canonicalProviderRoute({ providerNamespace, typePath }).route);
    if (scopeId) scopeId = canonicalResourceId(scopeId);
    const id = normalizeResourceId(subscriptionId, resourceGroupName, providerNamespace, typePath, scopeId);
    const key = id.toLowerCase();
    const previous = this.resources.get(key);
    const typeParts = typePath.split('/');
    const type = `${providerNamespace}/${typeParts.filter((_, index) => index % 2 === 0).join('/')}`;
    const roleAssignment = type === 'Microsoft.Authorization/roleAssignments';
    const existing = recoverFailedProvisioning && !roleAssignment ? withoutFailedProvisioning(previous, this.clock.now()) : previous;
    if (body.tags) checkTags(type, body.tags);
    if (type === 'Microsoft.Network/virtualNetworkGateways') {
      body = { ...nonNullFields(body), properties: nonNullFields(body.properties) };
    }
    if (type.toLowerCase() === 'microsoft.web/serverfarms' && body?.sku) {
      const preservePlatform = body.sku.name === 'Y1' && (body.sku.tier === 'Dynamic' || Object.values(body.sku).filter(value => value != null).length > 1);
      // A null field counts as left out.
      const sku = body.sku.name === 'Y1' ? Object.fromEntries(Object.entries(body.sku).filter(([, value]) => value != null)) : body.sku;
      body = { ...body, sku: canonicalPlanSku(sku) };
      if (body.sku.name === 'Y1' && body.sku.capacity === undefined) body.sku.capacity = 0;
      const dedicated = body.kind === undefined && body.properties?.reserved === undefined && /^[BSP]/i.test(body.sku.name);
      if (body.properties?.reserved == null && (body.reserved === undefined || dedicated)) {
        const { reserved, ...properties } = body.properties ?? {};
        body.properties = preservePlatform && existing?.properties?.reserved === true ? properties : { ...properties, reserved: false };
      }
      // Azure answers functionapp for a Consumption plan. A kind that alone names Linux stays, since nothing else would.
      if (body.sku.name === 'Y1' && ((body.properties?.reserved === undefined ? existing?.properties?.reserved : body.properties.reserved) === true || !/(^|,)\s*linux\s*(,|$)/i.test(body.kind))) body.kind = 'functionapp';
    }
    if (['Microsoft.ServiceBus/namespaces/queues', 'Microsoft.ServiceBus/namespaces/topics',
      'Microsoft.ServiceBus/namespaces/topics/subscriptions'].includes(type)) {
      const properties = Object.fromEntries(Object.entries(body.properties ?? {}).filter(([, value]) => value !== null));
      body = { ...body, properties: { status: existing?.properties.status ?? 'Active', ...properties } };
    }
    if (type === 'Microsoft.ServiceBus/namespaces/queues' && !existing) {
      const namespace = this.resources.get(key.slice(0, key.lastIndexOf('/queues/')));
      if (String(namespace?.sku?.name ?? namespace?.sku?.tier).toLowerCase() === 'basic') {
        body = { ...body, properties: {
          maxDeliveryCount: 10, maxSizeInMegabytes: 1024, lockDuration: 'PT1M', defaultMessageTimeToLive: 'P14D',
          deadLetteringOnMessageExpiration: false, requiresSession: false, enablePartitioning: false,
          ...body.properties,
        } };
      }
    }
    const name = typeParts.filter((_, index) => index % 2 === 1).join('/');
    const leafName = typeParts.at(-1);
    const ingress = body.properties?.configuration?.ingress
      ?? (existing?.globalstack?.syntheticIngress ? undefined : existing?.properties?.configuration?.ingress);
    if (['Microsoft.Web/sites', 'Microsoft.Web/serverfarms'].includes(type) && (!existing
      || type === 'Microsoft.Web/sites' && String(body.properties?.serverFarmId ?? existing.properties?.serverFarmId).toLowerCase()
        !== String(existing.properties?.serverFarmId).toLowerCase())) this.#webGenerations.set(key, this.random.uuid());
    const supportLevel = capability.primaryModes.join('+');
    const identity = type === 'Microsoft.DBforMySQL/flexibleServers' && Object.hasOwn(body, 'identity')
      ? body.identity : body.identity ?? existing?.identity;
    const deferredProvisioningError = provisioningError ?? aksDeferredProvisioningError(type, body);
    const lifecycleSequence = deferredProvisioningError
      ? [existing ? 'Updating' : 'Creating', 'Failed']
      : !existing
        ? (createSequence === undefined ? asyncLifecycleSequence(type) : createSequence)
        : null;
    const { encryption = existing?.properties?.encryption } = body.properties ?? {};
    let resource = {
      id,
      name,
      type,
      resourceGroupName,
      ...(providerNamespace === 'Microsoft.ApiManagement' ? apiManagementIdentityFields(typePath) : {}),
      // A subnet has no location of its own (captured).
      location: type === 'Microsoft.Network/virtualNetworks/subnets' ? undefined : body.location ?? existing?.location ?? 'global',
      tags: body.tags ?? existing?.tags ?? {},
      ...(type === 'Microsoft.Network/virtualNetworkGateways' ? { etag: `W/"${this.random.uuid()}"` } : {}),
      ...(zonalNetworkTypes.has(type) ? { zones: body.zones ?? existing?.zones } : {}),
      // A restored store can draw the same random values again, so each tag builds on the last one and on the content.
      ...(type === 'Microsoft.Storage/storageAccounts/blobServices/containers/immutabilityPolicies' ? { etag: `"${deterministicGuid(`${existing?.etag}|${this.random.uuid()}|${JSON.stringify(body.properties)}`)}"` } : {}),
      sku:
        type === 'Microsoft.Cache/redis' || type === 'Microsoft.Network/virtualNetworkGateways'
          ? undefined
          : type === 'Microsoft.Network/loadBalancers'
            ? {
                ...(body.sku ?? body.properties?.sku ?? existing?.sku ?? {}),
                name: (body.sku ?? body.properties?.sku ?? existing?.sku)?.name ?? 'Basic',
                tier: (body.sku ?? body.properties?.sku ?? existing?.sku)?.tier ?? 'Regional',
              }
            : type === 'Microsoft.Web/serverfarms' && ['P0v3', 'EP1'].includes(body.sku?.name)
              ? { ...body.sku, tier: body.sku.name === 'P0v3' ? 'Premium0V3' : 'ElasticPremium',
                  size: body.sku.name, family: body.sku.name === 'P0v3' ? 'Pv3' : 'EP' }
              : (body.sku ?? body.properties?.sku),
      // Azure reports every Linux plan as kind linux, whether the request omitted kind or sent app,linux.
      kind: type === 'Microsoft.Web/serverfarms' && body.properties?.reserved === true && [undefined, null, 'app,linux'].includes(body.kind) ? 'linux'
        : type === 'Microsoft.Web/serverfarms' && body.sku?.name !== 'Y1'
          && body.properties?.reserved === false && body.kind === undefined ? 'app' : body.kind,
      identity: materializeIdentity(this.issueIdentities ? issuedIdentity(identity, existing?.identity, this.random) : identity, id, existing?.identity),
      properties: {
        ...(roleAssignment || ['Microsoft.ServiceBus/namespaces/topics/subscriptions/rules', 'Microsoft.Web/sites/slots/config',
          'Microsoft.Network/virtualNetworks/subnets', 'Microsoft.Network/virtualNetworkGateways'].includes(type) ? {} : existing?.properties ?? {}),
        ...(type === 'Microsoft.Network/virtualNetworks/subnets' ? subnetInput(body.properties, existing?.properties)
          : type === 'Microsoft.Web/sites/slots/config' ? withoutProvisioningState(body.properties) : body.properties),
        ...(roleAssignment ? { provisioningState: 'Succeeded' } : {}),
        // Azure reports client affinity details only for a client-affine subscription.
        ...(type === 'Microsoft.ServiceBus/namespaces/topics/subscriptions' && (body.properties?.isClientAffine ?? existing?.properties?.isClientAffine) !== true
          ? { clientAffineProperties: undefined }
          : {}),
        ...(type === 'Microsoft.EventGrid/topics'
          ? { endpoint: eventGridTopicEndpoint(name, body.location ?? existing?.location ?? 'global') }
          : {}),
        ...(type === 'Microsoft.EventGrid/eventSubscriptions'
          ? {
              provisioningState: existing?.properties?.provisioningState ?? 'Succeeded',
              destination: body.properties?.destination === null ? null
                : body.properties?.destination ?? body.destination ?? existing?.properties?.destination ?? null,
              eventDeliverySchema: body.properties?.eventDeliverySchema ?? body.eventDeliverySchema ?? existing?.properties?.eventDeliverySchema ?? 'EventGridSchema',
              expirationTimeUtc: body.properties?.expirationTimeUtc ?? existing?.properties?.expirationTimeUtc ?? null,
            }
          : {}),
        ...(type === 'Microsoft.Storage/storageAccounts'
          ? {
              minimumTlsVersion:
                body.properties?.minimumTlsVersion
                ?? body.minimumTlsVersion
                ?? existing?.properties?.minimumTlsVersion
                ?? 'TLS1_1',
              allowBlobPublicAccess:
                body.properties?.allowBlobPublicAccess
                ?? body.allowBlobPublicAccess
                ?? existing?.properties?.allowBlobPublicAccess
                ?? false,
              supportsHttpsTrafficOnly:
                body.properties?.supportsHttpsTrafficOnly
                ?? body.enableHttpsTrafficOnly
                ?? body.supportsHttpsTrafficOnly
                ?? existing?.properties?.supportsHttpsTrafficOnly
                ?? true,
              primaryEndpoints:
                existing?.properties?.primaryEndpoints
                ?? {
                  blob: `https://${name}.blob.core.windows.net/`,
                  queue: `https://${name}.queue.core.windows.net/`,
                  table: `https://${name}.table.core.windows.net/`,
                  file: `https://${name}.file.core.windows.net/`,
                  web: `https://${name}.web.core.windows.net/`,
                  dfs: `https://${name}.dfs.core.windows.net/`,
                },
              primaryLocation:
                existing?.properties?.primaryLocation
                ?? body.location
                ?? existing?.location
                ?? 'global',
              publicNetworkAccess:
                body.properties?.publicNetworkAccess
                ?? body.publicNetworkAccess
                ?? existing?.properties?.publicNetworkAccess
                ?? 'Enabled',
              // Azure always reports the network rules of an account; these are its defaults.
              networkAcls:
                body.properties?.networkAcls
                ?? existing?.properties?.networkAcls
                ?? { bypass: 'AzureServices', defaultAction: 'Allow', ipRules: [], ipv6Rules: [], virtualNetworkRules: [] },
            }
          : {}),
        ...(type === 'Microsoft.EventGrid/systemTopics/eventSubscriptions'
          ? systemTopicSubscriptionDefaults(this, id, { ...existing?.properties, ...body.properties })
          : {}),
        ...(type === 'Microsoft.EventGrid/systemTopics'
          ? {
              provisioningState: existing?.properties?.provisioningState ?? 'Succeeded',
              metricResourceId: existing?.properties?.metricResourceId ?? id,
              createdAt: existing?.properties?.createdAt ?? this.nowIso(),
              updatedAt: this.nowIso(),
            }
          : {}),
        ...(type === 'Microsoft.EventHub/namespaces'
          ? {
              serviceBusEndpoint: existing?.properties?.serviceBusEndpoint ?? eventHubNamespaceEndpoint(name),
              // Fields Azure always reports for a namespace; clients such as azurerm read them without a null check.
              kafkaEnabled: body.properties?.kafkaEnabled ?? existing?.properties?.kafkaEnabled ?? true,
              zoneRedundant: body.properties?.zoneRedundant ?? existing?.properties?.zoneRedundant ?? false,
              isAutoInflateEnabled: body.properties?.isAutoInflateEnabled ?? existing?.properties?.isAutoInflateEnabled ?? false,
              maximumThroughputUnits: body.properties?.maximumThroughputUnits ?? existing?.properties?.maximumThroughputUnits ?? 0,
              metricId: existing?.properties?.metricId ?? `${subscriptionId}:${name.toLowerCase()}`,
              provisioningState: lifecycleSequence ? 'Creating' : existing?.properties?.provisioningState ?? 'Succeeded',
              status: lifecycleSequence ? 'Creating' : existing?.properties?.status ?? 'Active',
              createdAt: existing?.properties?.createdAt ?? this.nowIso(),
              updatedAt: this.nowIso(),
            }
          : {}),
        ...(type === 'Microsoft.EventHub/namespaces/eventhubs'
          ? {
              status: body.properties?.status ?? existing?.properties?.status ?? 'Active',
              createdAt: existing?.properties?.createdAt ?? this.nowIso(),
              updatedAt: this.nowIso(),
              partitionIds: existing?.properties?.partitionIds ?? Array.from(
                { length: body.properties?.partitionCount ?? existing?.properties?.partitionCount ?? 1 },
                (_, index) => String(index),
              ),
            }
          : {}),
        ...(type === 'Microsoft.Synapse/workspaces'
          ? {
              provisioningState: existing?.properties?.provisioningState ?? 'Succeeded',
              connectivityEndpoints: existing?.properties?.connectivityEndpoints ?? {
                web: `https://web.azuresynapse.net?workspace=%2fsubscriptions%2f${subscriptionId}%2fresourceGroups%2f${resourceGroupName}%2fproviders%2fMicrosoft.Synapse%2fworkspaces%2f${name}`,
                dev: `https://${name}.dev.azuresynapse.net`,
                sql: `${name}.sql.azuresynapse.net`,
                sqlOnDemand: `${name}-ondemand.sql.azuresynapse.net`,
              },
              createdAt: existing?.properties?.createdAt ?? this.nowIso(),
              updatedAt: this.nowIso(),
            }
          : {}),
        ...(type === 'Microsoft.Synapse/workspaces/sqlPools'
          ? {
              status: existing?.properties?.status ?? 'Online',
              provisioningState: existing?.properties?.provisioningState ?? 'Succeeded',
              createdAt: existing?.properties?.createdAt ?? this.nowIso(),
              updatedAt: this.nowIso(),
            }
          : {}),
        ...(type === 'Microsoft.DataMigration/services'
          ? {
              provisioningState: existing?.properties?.provisioningState ?? 'Succeeded',
              publicNetworkAccess: body.properties?.publicNetworkAccess ?? existing?.properties?.publicNetworkAccess ?? 'Enabled',
              createdAt: existing?.properties?.createdAt ?? this.nowIso(),
              updatedAt: this.nowIso(),
            }
          : {}),
        ...(type === 'Microsoft.DataMigration/services/projects'
          ? {
              provisioningState: existing?.properties?.provisioningState ?? 'Succeeded',
              migrationState: existing?.properties?.migrationState ?? 'Ready',
              createdAt: existing?.properties?.createdAt ?? this.nowIso(),
              updatedAt: this.nowIso(),
            }
          : {}),
        ...(type === 'Microsoft.DataMigration/services/projects/tasks'
          ? {
              taskType: body.properties?.taskType ?? existing?.properties?.taskType ?? null,
              state: existing?.properties?.state ?? 'Queued',
              output: existing?.properties?.output ?? [],
              errors: existing?.properties?.errors ?? [],
              commands: existing?.properties?.commands ?? [],
              createdAt: existing?.properties?.createdAt ?? this.nowIso(),
              updatedAt: this.nowIso(),
            }
          : {}),
        ...(type === 'Microsoft.App/managedEnvironments'
          ? {
              provisioningState: existing?.properties?.provisioningState ?? 'Succeeded',
              // Apps are served at <app>.<defaultDomain>, as on Azure; app FQDNs below use the same domain.
              defaultDomain: existing?.properties?.defaultDomain ?? `${resourceGroupName}.globalstack.local`,
              staticIp: existing?.properties?.staticIp ?? '10.255.0.10',
              createdAt: existing?.properties?.createdAt ?? this.nowIso(),
              updatedAt: this.nowIso(),
            }
          : {}),
        ...(type === 'Microsoft.App/containerApps'
          ? {
              provisioningState: existing?.properties?.provisioningState ?? 'Succeeded',
              latestRevisionName: existing?.properties?.latestRevisionName ?? `${leafName}--0000001`,
              configuration: {
                ...(body.properties?.configuration ?? existing?.properties?.configuration ?? {}),
                ingress: {
                  ...ingress,
                  fqdn: ingress?.fqdn ?? existing?.properties?.configuration?.ingress?.fqdn ?? `${leafName}.${resourceGroupName}.globalstack.local`,
                },
              },
              createdAt: existing?.properties?.createdAt ?? this.nowIso(),
              updatedAt: this.nowIso(),
            }
          : {}),
        ...(type === 'Microsoft.ApiManagement/service'
          ? {
              gatewayUrl: existing?.properties?.gatewayUrl ?? apiManagementGatewayUrl(name),
              developerPortalUrl: existing?.properties?.developerPortalUrl ?? `${apiManagementGatewayUrl(name)}/developer`,
            }
          : {}),
        ...(type === 'Microsoft.Web/serverfarms' && ['P0v3', 'EP1', 'EP2', 'EP3'].includes(body.sku?.name)
          ? { name, reserved: body.properties?.reserved === true, numberOfWorkers: 1, currentNumberOfWorkers: 1,
              perSiteScaling: false, elasticScaleEnabled: body.sku.name !== 'P0v3',
              maximumElasticWorkerCount: body.properties?.maximumElasticWorkerCount ?? 1,
              zoneRedundant: false, provisioningState: lifecycleSequence ? 'Creating' : 'Succeeded' }
          : {}),
        // Dedicated plans store an elastic worker limit of 1 whatever the request asked for.
        ...(type === 'Microsoft.Web/serverfarms' && body.properties?.maximumElasticWorkerCount !== undefined && !/^(EP|WS|FC|Y)/i.test(body.sku?.name ?? '')
          ? { maximumElasticWorkerCount: 1 }
          : {}),
        ...(type === 'Microsoft.Web/sites'
          ? {
              // This is an emulated SQL egress identity, not a host-routable address.
              outboundIpAddresses: publicIpAddress(`${id}:${this.#webGenerations.get(key)}`),
              possibleOutboundIpAddresses: publicIpAddress(`${id}:${this.#webGenerations.get(key)}`),
              defaultHostName: existing?.properties?.defaultHostName ?? functionAppHostName(name),
              hostNames: existing?.properties?.hostNames ?? [functionAppHostName(name)],
              state: lifecycleSequence ? 'Starting' : 'Running',
              resourceGroup: resourceGroupName,
              // Azure reports the tier of the site's plan here.
              sku: this.resources.get(String(body.properties?.serverFarmId ?? existing?.properties?.serverFarmId ?? '').toLowerCase())?.sku?.tier ?? existing?.properties?.sku,
              enabled: body.properties?.enabled ?? existing?.properties?.enabled ?? true,
            }
          : {}),
        ...(type === 'Microsoft.Web/sites/slots'
          ? {
              defaultHostName: existing?.properties?.defaultHostName ?? functionAppHostName(name.replace('/', '-')),
              hostNames: existing?.properties?.hostNames ?? [functionAppHostName(name.replace('/', '-'))],
              state: existing?.properties?.state ?? 'Running',
              enabled: body.properties?.enabled ?? existing?.properties?.enabled ?? true,
            }
          : {}),
        ...(type === 'Microsoft.KeyVault/vaults'
          ? {
              vaultUri: existing?.properties?.vaultUri ?? keyVaultUri(name),
            }
          : {}),
        ...(type === 'Microsoft.ContainerRegistry/registries/scopeMaps' ? {
          description: body.properties.description ?? '', type: 'UserDefined',
          creationDate: existing?.properties?.creationDate ?? this.nowIso(),
        } : {}),
        ...(type === 'Microsoft.ContainerRegistry/registries'
          ? {
              loginServer: existing?.properties?.loginServer ?? registryHost(name),
              creationDate: existing?.properties?.creationDate ?? this.nowIso(),
              adminUserEnabled: body.properties?.adminUserEnabled ?? existing?.properties?.adminUserEnabled ?? false,
              publicNetworkAccess: body.properties?.publicNetworkAccess ?? existing?.properties?.publicNetworkAccess ?? 'Enabled',
          }
          : {}),
        ...(type === 'Microsoft.ManagedIdentity/userAssignedIdentities'
          ? userAssignedIdentityProperties(existing?.properties, this.random)
          : {}),
        ...(type === 'Microsoft.DBforPostgreSQL/flexibleServers'
          ? {
              fullyQualifiedDomainName: existing?.properties?.fullyQualifiedDomainName ?? postgresqlFullyQualifiedDomainName(name),
              state: lifecycleSequence ? 'Ready' : existing?.properties?.state ?? 'Ready',
            }
          : {}),
        ...(type === 'Microsoft.Sql/servers'
          ? {
              fullyQualifiedDomainName: existing?.properties?.fullyQualifiedDomainName ?? `${name}.database.windows.net`,
              state: 'Ready',
              version: body.properties?.version ?? existing?.properties?.version ?? '12.0',
              publicNetworkAccess: body.properties?.publicNetworkAccess ?? existing?.properties?.publicNetworkAccess ?? 'Enabled',
              minimalTlsVersion: body.properties?.minimalTlsVersion ?? existing?.properties?.minimalTlsVersion ?? '1.2',
              ...(body.properties?.administrators ?? existing?.properties?.administrators
                ? { administrators: { administratorType: 'ActiveDirectory', principalType: 'Application',
                    ...(body.properties?.administrators ?? existing.properties.administrators),
                    azureADOnlyAuthentication: (body.properties?.administrators ?? existing.properties.administrators).azureADOnlyAuthentication === true } }
                : {}),
            }
          : {}),
        ...(type === 'Microsoft.Sql/servers/databases' ? sqlDatabaseProperties(body, existing, { at: this.nowIso(), random: this.random }) : {}),
        ...(type === 'Microsoft.DBforMySQL/flexibleServers'
          ? {
              fullyQualifiedDomainName: existing?.properties?.fullyQualifiedDomainName ?? mysqlFullyQualifiedDomainName(name),
              state: lifecycleSequence ? 'Ready' : existing?.properties?.state ?? 'Ready',
            }
          : {}),
        ...(type === 'Microsoft.DocumentDB/databaseAccounts'
          ? {
              documentEndpoint: existing?.properties?.documentEndpoint ?? cosmosDocumentEndpoint(name),
              // Defaults Azure reports for an account that did not set them.
              backupPolicy: body.properties?.backupPolicy ?? existing?.properties?.backupPolicy
                ?? { type: 'Periodic', periodicModeProperties: { backupIntervalInMinutes: 240, backupRetentionIntervalInHours: 8, backupStorageRedundancy: 'Geo' } },
              consistencyPolicy: { maxIntervalInSeconds: 5, maxStalenessPrefix: 100,
                ...(existing?.properties?.consistencyPolicy ?? {}), ...(body.properties?.consistencyPolicy ?? {}) },
              analyticalStorageConfiguration: body.properties?.analyticalStorageConfiguration ?? existing?.properties?.analyticalStorageConfiguration
                ?? { schemaType: 'WellDefined' },
              minimalTlsVersion: body.properties?.minimalTlsVersion ?? existing?.properties?.minimalTlsVersion ?? 'Tls12',
              ...cosmosAccountLocations(name, body.properties?.locations ?? existing?.properties?.locations, body.location ?? existing?.location),
              provisioningState: lifecycleSequence ? 'Creating' : existing?.properties?.provisioningState ?? 'Succeeded',
            }
          : {}),
        ...(type === 'Microsoft.Devices/IotHubs'
          ? {
              hostName: existing?.properties?.hostName ?? iotHubHostName(name),
              provisioningState: lifecycleSequence ? lifecycleSequence[0] : existing?.properties?.provisioningState ?? 'Succeeded',
              state: existing?.properties?.state ?? 'Active',
              eventHubEndpoints: existing?.properties?.eventHubEndpoints ?? {
                events: {
                  endpoint: `sb://${name}.servicebus.windows.net/`,
                  path: 'messages/events',
                  partitionCount: 4,
                  retentionTimeInDays: 1,
                },
              },
            }
          : {}),
        ...(type === 'Microsoft.DigitalTwins/digitalTwinsInstances'
          ? {
              hostName: existing?.properties?.hostName ?? digitalTwinsHostName(name, body.location ?? existing?.location ?? 'global'),
              provisioningState: lifecycleSequence ? lifecycleSequence[0] : existing?.properties?.provisioningState ?? 'Succeeded',
              publicNetworkAccess: body.properties?.publicNetworkAccess ?? existing?.properties?.publicNetworkAccess ?? 'Enabled',
            }
          : {}),
        ...(type === 'Microsoft.CognitiveServices/accounts'
          ? {
              customSubDomainName: existing?.properties?.customSubDomainName ?? body.properties?.customSubDomainName ?? name,
              ...cognitiveServicesEndpoints(body.kind ?? existing?.kind,
                existing?.properties?.customSubDomainName ?? body.properties?.customSubDomainName ?? name),
              dateCreated: existing?.properties?.dateCreated ?? this.nowIso(),
              provisioningState: lifecycleSequence ? lifecycleSequence[0] : existing?.properties?.provisioningState ?? 'Succeeded',
              publicNetworkAccess: body.properties?.publicNetworkAccess ?? existing?.properties?.publicNetworkAccess ?? 'Enabled',
            }
          : {}),
        ...(type === 'Microsoft.CognitiveServices/accounts/deployments'
          ? {
              currentCapacity: body.sku?.capacity ?? existing?.properties?.currentCapacity ?? 1,
              raiPolicyName: body.properties?.raiPolicyName ?? existing?.properties?.raiPolicyName ?? 'Microsoft.DefaultV2',
              provisioningState: 'Succeeded',
            }
          : {}),
        ...(type === 'Microsoft.Search/searchServices'
          ? {
              endpoint: existing?.properties?.endpoint ?? searchServiceEndpoint(name),
              hostName: existing?.properties?.hostName ?? `${name}.search.windows.net`,
              provisioningState: lifecycleSequence ? lifecycleSequence[0] : existing?.properties?.provisioningState ?? 'Succeeded',
              publicNetworkAccess: body.properties?.publicNetworkAccess ?? existing?.properties?.publicNetworkAccess ?? 'Enabled',
            }
          : {}),
        ...(type === 'Microsoft.Cache/redis'
          ? {
              sku: body.properties?.sku ?? existing?.properties?.sku,
              hostName: existing?.properties?.hostName ?? redisHostName(name),
              port: existing?.properties?.port ?? 6379,
              sslPort: existing?.properties?.sslPort ?? 6380,
              provisioningState: lifecycleSequence ? 'Creating' : existing?.properties?.provisioningState ?? 'Succeeded',
            }
          : {}),
        // Azure Managed Redis host names are <name>.<region>.redis.azure.net.
        ...(type === 'Microsoft.Cache/redisEnterprise'
          ? {
              hostName: existing?.properties?.hostName ?? `${name}.${String(body.location ?? existing?.location ?? 'global').toLowerCase().replace(/\s+/g, '')}.redis.azure.net`,
              publicNetworkAccess: body.properties?.publicNetworkAccess ?? existing?.properties?.publicNetworkAccess ?? 'Enabled',
            }
          : {}),
        ...(type === 'Microsoft.Logic/workflows'
          ? {
              state: body.properties?.state ?? existing?.properties?.state ?? 'Enabled',
              accessEndpoint: existing?.properties?.accessEndpoint ?? `https://logic.azure.com/workflows/${name}`,
            }
          : {}),
        ...(type === 'Microsoft.Network/virtualNetworks/virtualNetworkPeerings'
          ? {
              remoteVirtualNetwork:
                body.properties?.remoteVirtualNetwork
                ?? existing?.properties?.remoteVirtualNetwork
                ?? null,
              allowVirtualNetworkAccess:
                body.properties?.allowVirtualNetworkAccess
                ?? existing?.properties?.allowVirtualNetworkAccess
                ?? true,
              allowForwardedTraffic:
                body.properties?.allowForwardedTraffic
                ?? existing?.properties?.allowForwardedTraffic
                ?? false,
              allowGatewayTransit:
                body.properties?.allowGatewayTransit
                ?? existing?.properties?.allowGatewayTransit
                ?? false,
              useRemoteGateways:
                body.properties?.useRemoteGateways
                ?? existing?.properties?.useRemoteGateways
                ?? false,
              peeringState: existing?.properties?.peeringState ?? 'Connected',
              provisioningState: existing?.properties?.provisioningState ?? 'Succeeded',
            }
          : {}),
        ...(type === 'Microsoft.Insights/components'
          ? {
              AppId: existing?.properties?.AppId ?? appInsightsAppId(id),
              InstrumentationKey: existing?.properties?.InstrumentationKey ?? appInsightsInstrumentationKey(id),
              ConnectionString: existing?.properties?.ConnectionString ?? appInsightsConnectionString(id, body.location ?? existing?.location ?? 'global'),
              ApplicationId: existing?.properties?.ApplicationId ?? appInsightsAppId(id),
              provisioningState: lifecycleSequence ? lifecycleSequence[0] : existing?.properties?.provisioningState ?? 'Succeeded',
            }
          : {}),
        ...(type === 'Microsoft.OperationalInsights/workspaces'
          ? {
              customerId: existing?.properties?.customerId ?? operationalInsightsWorkspaceCustomerId(id),
              provisioningState: lifecycleSequence ? lifecycleSequence[0] : existing?.properties?.provisioningState ?? 'Succeeded',
              publicNetworkAccessForIngestion:
                body.properties?.publicNetworkAccessForIngestion
                ?? existing?.properties?.publicNetworkAccessForIngestion
                ?? 'Enabled',
              publicNetworkAccessForQuery:
                body.properties?.publicNetworkAccessForQuery
                ?? existing?.properties?.publicNetworkAccessForQuery
                ?? 'Enabled',
            }
          : {}),
        ...(type === 'Microsoft.Cdn/profiles'
          ? {
              provisioningState: lifecycleSequence ? 'Creating' : existing?.properties?.provisioningState ?? 'Succeeded',
              resourceState: existing?.properties?.resourceState ?? 'Active',
            }
          : {}),
        ...(type === 'Microsoft.Cdn/profiles/afdEndpoints'
          ? {
              hostName: existing?.properties?.hostName ?? `${leafName}.azurefd.net`,
              provisioningState: lifecycleSequence ? 'Creating' : existing?.properties?.provisioningState ?? 'Succeeded',
              deploymentStatus: existing?.properties?.deploymentStatus ?? 'NotStarted',
              enabledState: body.properties?.enabledState ?? existing?.properties?.enabledState ?? 'Enabled',
            }
          : {}),
        ...(type === 'Microsoft.Cdn/profiles/originGroups'
          ? {
              provisioningState: lifecycleSequence ? 'Creating' : existing?.properties?.provisioningState ?? 'Succeeded',
              deploymentStatus: existing?.properties?.deploymentStatus ?? 'NotStarted',
              profileName: existing?.properties?.profileName ?? typeParts[1],
              sessionAffinityState:
                body.properties?.sessionAffinityState
                ?? body.sessionAffinityState
                ?? existing?.properties?.sessionAffinityState
                ?? 'Disabled',
            }
          : {}),
        ...(type === 'Microsoft.Cdn/profiles/originGroups/origins'
          ? {
              provisioningState: lifecycleSequence ? 'Creating' : existing?.properties?.provisioningState ?? 'Succeeded',
              deploymentStatus: existing?.properties?.deploymentStatus ?? 'NotStarted',
              profileName: existing?.properties?.profileName ?? typeParts[1],
              originGroupName: existing?.properties?.originGroupName ?? typeParts[3],
              enabledState:
                body.properties?.enabledState
                ?? body.enabledState
                ?? existing?.properties?.enabledState
                ?? 'Enabled',
              enforceCertificateNameCheck:
                body.properties?.enforceCertificateNameCheck
                ?? body.enforceCertificateNameCheck
                ?? existing?.properties?.enforceCertificateNameCheck
                ?? true,
            }
          : {}),
        ...(type === 'Microsoft.Cdn/profiles/endpoints'
          ? {
              hostName: existing?.properties?.hostName ?? `${leafName}.azureedge.net`,
              provisioningState: lifecycleSequence ? 'Creating' : existing?.properties?.provisioningState ?? 'Succeeded',
              resourceState: existing?.properties?.resourceState ?? 'Running',
            }
          : {}),
        ...(type === 'Microsoft.Cdn/profiles/afdEndpoints/routes'
          ? {
              provisioningState: lifecycleSequence ? 'Creating' : existing?.properties?.provisioningState ?? 'Succeeded',
              deploymentStatus: existing?.properties?.deploymentStatus ?? 'NotStarted',
              profileName: existing?.properties?.profileName ?? typeParts[1],
              endpointName: existing?.properties?.endpointName ?? typeParts[3],
              enabledState:
                body.properties?.enabledState
                ?? body.enabledState
                ?? existing?.properties?.enabledState
                ?? 'Enabled',
            }
          : {}),
        ...(
          (type === 'Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies'
            || type === 'Microsoft.Network/FrontDoorWebApplicationFirewallPolicies')
          ? {
              provisioningState: lifecycleSequence ? 'Creating' : existing?.properties?.provisioningState ?? 'Succeeded',
              resourceState: existing?.properties?.resourceState ?? 'Enabled',
            }
          : {}),
        ...(type === 'Microsoft.Cdn/profiles/securityPolicies'
          ? {
              provisioningState: lifecycleSequence ? 'Creating' : existing?.properties?.provisioningState ?? 'Succeeded',
              deploymentStatus: existing?.properties?.deploymentStatus ?? 'NotStarted',
            }
          : {}),
        ...(type === 'Microsoft.AppConfiguration/configurationStores'
          ? {
              endpoint: existing?.properties?.endpoint ?? `https://${name}.azconfig.io`,
              provisioningState: lifecycleSequence ? 'Creating' : existing?.properties?.provisioningState ?? 'Succeeded',
              creationDate: existing?.properties?.creationDate ?? this.nowIso(),
              disableLocalAuth: body.properties?.disableLocalAuth ?? existing?.properties?.disableLocalAuth ?? false,
              publicNetworkAccess: body.properties?.publicNetworkAccess ?? existing?.properties?.publicNetworkAccess ?? null,
              encryption: { ...encryption, keyVaultProperties: Object.keys(encryption?.keyVaultProperties ?? {}).length ? encryption.keyVaultProperties : null },
          }
          : {}),
        ...(type === 'Microsoft.DurableTask/schedulers'
          ? {
              endpoint: existing?.properties?.endpoint
                ?? `https://${name.toLowerCase()}.${String(body.location ?? existing?.location ?? 'westus2').toLowerCase().replace(/\s+/g, '')}.durabletask.io`,
              provisioningState: lifecycleSequence ? 'Creating' : existing?.properties?.provisioningState ?? 'Succeeded',
            }
          : {}),
        ...(type === 'Microsoft.DurableTask/schedulers/taskHubs'
          ? {
              dashboardUrl: existing?.properties?.dashboardUrl
                ?? `https://dashboard.durabletask.io/subscriptions/${subscriptionId}/schedulers/${typeParts[1]}/taskhubs/${typeParts[3]}`,
              provisioningState: lifecycleSequence ? 'Creating' : existing?.properties?.provisioningState ?? 'Succeeded',
            }
          : {}),
        ...(type === 'Microsoft.Storage/storageAccounts/fileServices/shares'
          ? {
              accessTier: body.properties?.accessTier ?? existing?.properties?.accessTier ?? 'TransactionOptimized',
              enabledProtocols: existing?.properties?.enabledProtocols ?? body.properties?.enabledProtocols ?? 'SMB',
              shareQuota: body.properties?.shareQuota ?? existing?.properties?.shareQuota ?? 5120,
              deleted: false,
              version: existing?.properties?.version ?? this.nowIso(),
            }
          : {}),
        ...(type === 'Microsoft.ContainerService/managedClusters'
          ? (() => {
              const location = body.location ?? existing?.location ?? 'global';
              const dnsPrefix = body.properties?.dnsPrefix ?? existing?.properties?.dnsPrefix ?? name;
              const version = body.properties?.kubernetesVersion ?? existing?.properties?.kubernetesVersion ?? '1.29.2';
              const apiServerAccessProfile = materializeAksApiServerAccessProfile(
                body.properties?.apiServerAccessProfile ?? {},
                existing?.properties?.apiServerAccessProfile ?? {},
              );
              const privateFQDN = apiServerAccessProfile.enablePrivateCluster === true
                ? existing?.properties?.privateFQDN ?? aksPrivateFqdn(name, location, dnsPrefix)
                : undefined;
              return {
                fqdn: existing?.properties?.fqdn ?? aksFqdn(name, location, dnsPrefix),
                privateFQDN,
                apiServerAccessProfile,
                networkProfile: materializeAksNetworkProfile(
                  body.properties?.networkProfile ?? {},
                  existing?.properties?.networkProfile ?? {},
                ),
                nodeResourceGroup: body.properties?.nodeResourceGroup ?? existing?.properties?.nodeResourceGroup ?? aksNodeResourceGroup(resourceGroupName, name, location),
                currentKubernetesVersion: version,
                kubernetesVersion: version,
                credentialGeneration: existing?.properties?.credentialGeneration ?? 0,
                powerState: { code: 'Running' },
                agentPoolProfiles: (body.properties?.agentPoolProfiles ?? existing?.properties?.agentPoolProfiles ?? []).map(pool =>
                  materializeAksAgentPoolProfile(
                    pool,
                    (existing?.properties?.agentPoolProfiles ?? []).find(existingPool => String(existingPool?.name ?? '').toLowerCase() === String(pool?.name ?? '').toLowerCase()),
                    { clusterVersion: version },
                  )
                ),
              };
            })()
          : {}),
        ...(type === 'Microsoft.ContainerService/managedClusters/agentPools'
          ? (() => {
              const parentCluster = this.resources.get(id.toLowerCase().replace(/\/agentpools\/[^/]+$/, ''));
              const clusterVersion = parentCluster?.properties?.kubernetesVersion ?? parentCluster?.properties?.currentKubernetesVersion ?? null;
              return {
                ...materializeAksAgentPoolProfile(body.properties ?? {}, existing?.properties ?? {}, { clusterVersion }),
                count: body.properties?.count ?? existing?.properties?.count ?? 1,
                vmSize: body.properties?.vmSize ?? existing?.properties?.vmSize ?? 'Standard_DS2_v2',
              };
            })()
          : {}),
        ...(type === 'Microsoft.Network/virtualNetworkGateways'
          ? (() => {
              const p = body.properties, vpn = p.gatewayType.toLowerCase() === 'vpn';
              const ipConfigurations = p.ipConfigurations.map(({ name, properties }) => ({
                name, id: `${id}/ipConfigurations/${name}`, type: type + '/ipConfigurations', etag: `W/"${this.random.uuid()}"`,
                properties: { ...nonNullFields(properties), subnet: { id: properties.subnet.id },
                  publicIPAddress: { id: properties.publicIPAddress.id },
                  privateIPAllocationMethod: properties.privateIPAllocationMethod ?? 'Dynamic',
                  provisioningState: 'Succeeded' },
              }));
              return {
                ...deepClone(gatewayDefaults),
                ...(vpn ? {} : { vpnClientConfiguration: undefined }),
                ...Object.fromEntries(gatewayFlags.map(name => [name, p[name] ?? false])),
                resourceGuid: existing?.properties?.resourceGuid ?? deterministicGuid(id),
                sku: { name: p.sku.name, tier: p.sku.tier ?? p.sku.name, capacity: 2 },
                packetCaptureDiagnosticState: 'None',
                vpnType: p.vpnType ?? (vpn ? 'RouteBased' : undefined),
                vpnGatewayGeneration: p.vpnGatewayGeneration ?? (vpn ? (/^VpnGw[45]/i.test(p.sku.name) ? 'Generation2' : 'Generation1') : 'None'),
                ipConfigurations,
                bgpSettings: { asn: p.bgpSettings?.asn ?? 65515, peerWeight: p.bgpSettings?.peerWeight ?? 0 },
              };
            })()
          : {}),
        ...(type === 'Microsoft.Network/natGateways'
          ? { idleTimeoutInMinutes: body.properties?.idleTimeoutInMinutes ?? 4 }
          : {}),
        ...(type === 'Microsoft.Network/dnsZones'
          ? {
              nameServers: existing?.properties?.nameServers ?? dnsNameServers(name),
              numberOfRecordSets: existing?.properties?.numberOfRecordSets ?? 2,
            }
          : {}),
        ...(type === 'Microsoft.Network/publicIPAddresses'
          ? {
              publicIPAllocationMethod:
                body.properties?.publicIPAllocationMethod
                ?? body.publicIPAllocationMethod
                ?? existing?.properties?.publicIPAllocationMethod
                ?? 'Static',
              publicIPAddressVersion:
                body.properties?.publicIPAddressVersion
                ?? body.publicIPAddressVersion
                ?? existing?.properties?.publicIPAddressVersion
                ?? 'IPv4',
              idleTimeoutInMinutes:
                body.properties?.idleTimeoutInMinutes
                ?? body.idleTimeoutInMinutes
                ?? existing?.properties?.idleTimeoutInMinutes
                ?? 4,
              ipAddress: existing?.properties?.ipAddress ?? publicIpAddress(id),
              dnsSettings: (() => {
                const existingDns = existing?.properties?.dnsSettings ?? {};
                const inputDns = deepClone(body.properties?.dnsSettings ?? body.dnsSettings ?? {});
                const label = inputDns.domainNameLabel ?? existingDns.domainNameLabel;
                if (!label && Object.keys(existingDns).length === 0 && Object.keys(inputDns).length === 0) {
                  return undefined;
                }
                return {
                  ...existingDns,
                  ...inputDns,
                  ...(label ? { domainNameLabel: label, fqdn: publicIpFqdn(label, body.location ?? existing?.location ?? 'eastus') } : {}),
                };
              })(),
              provisioningState: lifecycleSequence ? 'Creating' : existing?.properties?.provisioningState ?? 'Succeeded',
              resourceGuid: existing?.properties?.resourceGuid ?? createHash('sha256').update(`globalstack:pip:${id}`).digest('hex').slice(0, 32),
            }
          : {}),
        ...(type === 'Microsoft.Network/applicationGateways'
          ? {
              gatewayIPConfigurations:
                body.properties?.gatewayIPConfigurations
                ?? body.gatewayIPConfigurations
                ?? existing?.properties?.gatewayIPConfigurations
                ?? [],
              frontendIPConfigurations:
                body.properties?.frontendIPConfigurations
                ?? body.frontendIPConfigurations
                ?? existing?.properties?.frontendIPConfigurations
                ?? [],
              frontendPorts:
                body.properties?.frontendPorts
                ?? body.frontendPorts
                ?? existing?.properties?.frontendPorts
                ?? [],
              backendAddressPools:
                body.properties?.backendAddressPools
                ?? body.backendAddressPools
                ?? existing?.properties?.backendAddressPools
                ?? [],
              backendHttpSettingsCollection:
                body.properties?.backendHttpSettingsCollection
                ?? body.backendHttpSettingsCollection
                ?? existing?.properties?.backendHttpSettingsCollection
                ?? [],
              httpListeners:
                body.properties?.httpListeners
                ?? body.httpListeners
                ?? existing?.properties?.httpListeners
                ?? [],
              requestRoutingRules:
                body.properties?.requestRoutingRules
                ?? body.requestRoutingRules
                ?? existing?.properties?.requestRoutingRules
                ?? [],
              operationalState: 'Running',
              resourceGuid: existing?.properties?.resourceGuid ?? createHash('sha256').update(`globalstack:appgw:${id}`).digest('hex').slice(0, 32),
            }
          : {}),
        ...(type === 'Microsoft.Network/loadBalancers'
          ? {
              ...Object.fromEntries(balancerCollections.map(key => {
                const entries = body.properties?.[key] ?? body[key] ?? [];
                return [key, entries.map(entry => loadBalancerEntry(id, key, entry))];
              })),
              provisioningState: lifecycleSequence ? 'Creating' : existing?.properties?.provisioningState ?? 'Succeeded',
              resourceGuid: existing?.properties?.resourceGuid ?? createHash('sha256').update(`globalstack:lb:${id}`).digest('hex').slice(0, 32),
            }
          : {}),
        ...((type.startsWith('Microsoft.Network/dnsZones/') || type.startsWith('Microsoft.Network/privateDnsZones/'))
          && !type.endsWith('/virtualNetworkLinks')
          ? {
              fqdn: existing?.properties?.fqdn ?? dnsRecordFqdn(typePath),
            }
          : {}),
        ...(type === 'Microsoft.KeyVault/vaults/secrets'
          ? {
              secretUri: existing?.properties?.secretUri ?? keyVaultSecretUri(name),
              secretUriWithVersion: existing?.properties?.secretUriWithVersion ?? `${keyVaultSecretUri(name)}/globalstack-version`,
              vaultName: keyVaultChildVaultName(name),
            }
          : {}),
        ...(type === 'Microsoft.KeyVault/vaults/keys'
          ? {
              keyUri: existing?.properties?.keyUri ?? keyVaultKeyUri(name),
              keyUriWithVersion: existing?.properties?.keyUriWithVersion ?? `${keyVaultKeyUri(name)}/globalstack-version`,
              vaultName: keyVaultChildVaultName(name),
            }
          : {}),
        // A settings document of a slot holds only what was written: clients read every key of a dictionary as an entry.
        ...(type === 'Microsoft.Web/sites/slots/config' ? {} : { provisioningState: lifecycleSequence ? lifecycleSequence[0] : 'Succeeded' }),
        ...(type === 'Microsoft.ServiceBus/namespaces'
          ? { status: lifecycleSequence ? lifecycleSequence[0] : 'Succeeded' }
          : {}),
      },
      apiVersion,
      ...(type === 'Microsoft.Insights/components'
        ? {
            appId: existing?.appId ?? appInsightsAppId(id),
            instrumentationKey: existing?.instrumentationKey ?? appInsightsInstrumentationKey(id),
            connectionString: existing?.connectionString ?? appInsightsConnectionString(id, body.location ?? existing?.location ?? 'global'),
          }
        : {}),
      ...(type === 'Microsoft.OperationalInsights/workspaces'
        ? {
            customerId: existing?.customerId ?? operationalInsightsWorkspaceCustomerId(id),
          }
        : {}),
      globalstack: {
        ...(type === 'Microsoft.App/containerApps' ? { syntheticIngress: !ingress } : {}),
        ...(existing?.globalstack?.databaseSettings ? { databaseSettings: existing.globalstack.databaseSettings } : {}),
        ...(existing?.globalstack?.rootRuleDeleted ? { rootRuleDeleted: true } : {}),
        ...(type === 'Microsoft.Insights/components' && existing?.globalstack?.billingFeatures ? { billingFeatures: existing.globalstack.billingFeatures } : {}),
        supportLevel: type === 'Microsoft.Web/serverfarms' ? 'globalstack-facade' : supportLevel,
        capabilityId: capability.id,
        backingEngines: type === 'Microsoft.Web/serverfarms' ? [] : capability.backingEngines,
        emulationDepth: type === 'Microsoft.Web/serverfarms' ? 'metadata-only-control-plane' : emulationDepth(capability),
        realAzureApiComplete: false,
        cloudValidated: capability.cloudValidated,
        knownGaps: capability.knownGaps,
        ...(lifecycleSequence
          ? {
              lifecycleState: {
                provisioningSequence: lifecycleSequence,
                readCount: 0,
                ...(deferredProvisioningError
                  ? {
                      terminalStatus: 'Failed',
                      error: deferredProvisioningError,
                    }
                  : {}),
              },
            }
          : !roleAssignment && existing?.globalstack?.lifecycleState
            ? { lifecycleState: existing.globalstack.lifecycleState }
            : {}),
      },
    };
    if (type === 'Microsoft.Storage/storageAccounts') {
      const { properties, sku } = resource;
      // Without a known region pair, a geo-redundant account keeps what it has.
      if (secondaryLocation || typeof sku?.name !== 'string' || !/^Standard_(RA)?GZ?RS$/.test(sku.name)) {
        delete properties.secondaryLocation;
        delete properties.statusOfSecondary;
        delete properties.secondaryEndpoints;
      }
      if (secondaryLocation) {
        properties.secondaryLocation = secondaryLocation;
        properties.statusOfSecondary = 'available';
        if (sku.name.startsWith('Standard_RA')) {
          properties.secondaryEndpoints = {};
          for (const service of ['blob', 'queue', 'table', 'web', 'dfs']) {
            properties.secondaryEndpoints[service] = `https://${name}-secondary.${service}.core.windows.net/`;
          }
        }
      }
    }
    if (type === 'Microsoft.Insights/privateLinkScopes' || type === 'Microsoft.Insights/privateLinkScopes/scopedResources') {
      const now = this.nowIso();
      resource.etag = this.monitorEtag(key, existing?.etag);
      resource.systemData = { createdAt: existing?.systemData?.createdAt ?? now, lastModifiedAt: now };
      if (type === 'Microsoft.Insights/privateLinkScopes') {
        resource.kind = null;
        const settings = body.properties?.accessModeSettings;
        resource.properties = { scopeId: existing?.properties.scopeId ?? deterministicGuid(`${key}|${this.random.uuid()}`), provisioningState: 'Succeeded' };
        if (settings) resource.properties.accessModeSettings = deepClone(settings);
      } else {
        delete resource.location;
        delete resource.tags;
        resource.properties = { linkedResourceId: body.properties.linkedResourceId, provisioningState: 'Succeeded' };
      }
    }
    if (type === 'Microsoft.Sql/servers/databases' && (body.sku || existing?.sku)) resource.sku = resource.properties.currentSku;
    if (type === 'Microsoft.ContainerRegistry/registries') {
      if (body.sku?.name === 'Premium') {
        resource.properties.networkRuleSet = { defaultAction: 'Allow', ipRules: [], ...resource.properties.networkRuleSet };
      } else delete resource.properties.networkRuleSet;
    }
    if (type === 'Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies'
      && body.properties?.policySettings === undefined && body.policySettings === undefined) {
      delete resource.properties.policySettings;
    }
    if (['Microsoft.Network/privateDnsZones/SOA', 'Microsoft.Network/dnsZones/SOA'].includes(type) && existing) {
      // A PUT can switch the spelling of the record and TTL.
      for (const key of ['SOARecord', 'soaRecord', 'TTL', 'ttl']) {
        if (!Object.hasOwn(body.properties, key)) delete resource.properties[key];
      }
    }
    if (type.toLowerCase() === 'microsoft.eventhub/namespaces/eventhubs/consumergroups' && resource.properties.userMetadata === '') {
      delete resource.properties.userMetadata;
    }
    if (type === 'Microsoft.Network/virtualNetworks/virtualNetworkPeerings') {
      const network = id => id.slice(0, id.lastIndexOf('/virtualnetworkpeerings/'));
      const target = ({ properties }) => typeof properties?.remoteVirtualNetwork?.id === 'string' ? properties.remoteVirtualNetwork.id.toLowerCase() : null;
      const remote = target(resource);
      if (this.resources.get(remote)?.type === 'Microsoft.Network/virtualNetworks') {
        const back = this.resources.ofType(type).filter(peer => peer.id.toLowerCase() !== key && target(peer) === network(key) && network(peer.id.toLowerCase()) === remote);
        resource.properties.peeringState = back.length ? 'Connected' : 'Initiated';
        for (const peer of back) if (peer.properties.peeringState !== 'Connected') this.change(peer, { properties: { ...peer.properties, peeringState: 'Connected' } });
      }
    }
    if (type === 'Microsoft.Devices/IotHubs' && body.properties?.authorizationPolicies !== undefined) this.storeHubPolicies(resource, existing);
    const retainsSecrets = !Array.isArray(body.properties?.configuration?.secrets)
      && Array.isArray(resource.properties?.configuration?.secrets);
    resource = appSecretMetadata(type, resource, retainsSecrets ? undefined : this.appSecrets, key);
    withoutLinkedProperties(resource);
    storeOwnedResource(this.resources, key, resource);
    if (type === 'Microsoft.ApiManagement/service') this.deletedServices.delete(name.toLowerCase());
    if (tableCorsWrite && type.toLowerCase() === 'microsoft.storage/storageaccounts/tableservices' && key.endsWith('/default')) {
      this.#trackTableCors(key, apiVersion, existing?.properties?.cors?.corsRules, body.properties?.cors?.corsRules);
    }
    const changedTime = this.nowIso();
    this.resourceTimes.set(key, { createdTime: (existing && this.resourceTimes.get(key)?.createdTime) || changedTime, changedTime });
    if (type === 'Microsoft.Network/virtualNetworks') {
      const inlineSubnets = body.properties?.subnets ?? body.subnets;
      if (Array.isArray(inlineSubnets)) {
        const subnetCapability = capabilityForResourceType('Microsoft.Network/virtualNetworks/subnets') ?? capability;
        const subnetPrefix = `${key}/subnets/`;
        const expectedSubnetNames = new Set();
        for (const subnet of inlineSubnets) {
          const subnetName = String(subnet?.name ?? subnet?.subnetName ?? '').trim();
          if (!subnetName) continue;
          expectedSubnetNames.add(subnetName.toLowerCase());
          this.putResource({
            subscriptionId,
            resourceGroupName,
            providerNamespace,
            typePath: `${typePath}/subnets/${subnetName}`,
            scopeId,
            apiVersion,
            capability: subnetCapability,
            body: {
              tags: subnet.tags,
              properties: normalizeInlineSubnetProperties(subnet),
            },
          });
        }
        const removed = new Set();
        for (const resourceId of this.resources.keys()) {
          if (!resourceId.startsWith(subnetPrefix)) continue;
          const subnetName = resourceId.slice(subnetPrefix.length).split('/')[0];
          if (!expectedSubnetNames.has(subnetName)) removed.add(resourceId);
        }
        this.#removeInlineChildren(removed);
        this.onceKept(() => this.scopeRemoved());
      }
    }
    if (!existing && type === 'Microsoft.ServiceBus/namespaces/topics/subscriptions') this.putDefaultRule(resource);
    if (!existing && type.toLowerCase() === 'microsoft.eventhub/namespaces/eventhubs') {
      this.putResource({
        subscriptionId, resourceGroupName, providerNamespace, typePath: `${typePath}/consumergroups/$Default`, scopeId, apiVersion,
        capability: capabilityForResourceType('Microsoft.EventHub/namespaces/eventhubs/consumergroups'),
        body: { location: body.location, properties: {} },
      });
    }
    if (['microsoft.servicebus/namespaces', 'microsoft.eventhub/namespaces'].includes(type.toLowerCase()) && !existing) {
      // Azure gives every namespace a default network rule set that allows all traffic.
      this.putResource({
        subscriptionId, resourceGroupName, providerNamespace, typePath: `${typePath}/networkRuleSets/default`, scopeId, apiVersion,
        capability: capabilityForResourceType(`${type}/networkRuleSets`) ?? capability,
        body: { location: body.location, properties: { defaultAction: 'Allow', ipRules: [], publicNetworkAccess: 'Enabled',
          trustedServiceAccessEnabled: false, virtualNetworkRules: [] } },
      });
      const rules = type === 'Microsoft.EventHub/namespaces' ? 'authorizationRules' : 'AuthorizationRules';
      this.putResource({
        subscriptionId, resourceGroupName, providerNamespace, typePath: `${typePath}/${rules}/RootManageSharedAccessKey`, scopeId, apiVersion,
        capability: capabilityForResourceType(`${type}/${rules}`) ?? capability,
        body: { location: body.location, properties: { rights: ['Listen', 'Manage', 'Send'] } },
      });
    }
    if (type === 'Microsoft.Network/privateDnsZones' && !existing) {
      // Azure creates the zone's SOA record set with the zone.
      this.putResource({
        subscriptionId, resourceGroupName, providerNamespace, typePath: `${typePath}/SOA/@`, scopeId, apiVersion,
        capability: capabilityForResourceType('Microsoft.Network/privateDnsZones/SOA') ?? capability,
        body: { properties: { fqdn: `${leafName}.`, isAutoRegistered: false, ttl: 3600,
          soaRecord: { email: 'azureprivatedns-host.microsoft.com', expireTime: 2419200, host: 'azureprivatedns.net',
            minimumTtl: 10, refreshTime: 3600, retryTime: 300, serialNumber: 1 } } },
      });
    }
    if (type === 'Microsoft.ContainerService/managedClusters') {
      const inlineAgentPools = Array.isArray(resource.properties?.agentPoolProfiles) ? resource.properties.agentPoolProfiles : [];
      const agentPoolCapability = capabilityForResourceType('Microsoft.ContainerService/managedClusters/agentPools') ?? capability;
      const agentPoolPrefix = `${key}/agentpools/`;
      const expectedAgentPoolNames = new Set();
      for (const agentPool of inlineAgentPools) {
        const agentPoolName = String(agentPool?.name ?? '').trim();
        if (!agentPoolName) continue;
        expectedAgentPoolNames.add(agentPoolName.toLowerCase());
        this.putResource({
          subscriptionId,
          resourceGroupName,
          providerNamespace,
          typePath: `${typePath}/agentPools/${agentPoolName}`,
          scopeId,
          apiVersion,
          capability: agentPoolCapability,
          body: {
            location: body.location ?? existing?.location ?? 'global',
            tags: resource.tags,
            properties: deepClone(agentPool),
          },
        });
      }
      const removed = new Set();
      for (const resourceId of this.resources.keys()) {
        if (!resourceId.startsWith(agentPoolPrefix)) continue;
        const agentPoolName = resourceId.slice(agentPoolPrefix.length).split('/')[0];
        if (!expectedAgentPoolNames.has(agentPoolName)) removed.add(resourceId);
      }
      this.#removeInlineChildren(removed);
      this.onceKept(() => this.scopeRemoved());
    }
    if (type === 'Microsoft.ContainerService/managedClusters/agentPools') {
      const parentRoute = {
        subscriptionId,
        resourceGroupName,
        providerNamespace,
        typePath: typeParts.slice(0, -2).join('/'),
        scopeId,
      };
      const parentId = normalizeResourceId(
        parentRoute.subscriptionId,
        parentRoute.resourceGroupName,
        parentRoute.providerNamespace,
        parentRoute.typePath,
        parentRoute.scopeId ?? null,
      ).toLowerCase();
      const parentResource = this.resources.get(parentId);
      if (parentResource) {
        const profiles = Array.isArray(parentResource.properties?.agentPoolProfiles)
          ? [...parentResource.properties.agentPoolProfiles]
          : [];
        const existingIndex = profiles.findIndex(pool => String(pool?.name ?? '').toLowerCase() === String(leafName ?? '').toLowerCase());
        const materialized = materializeAksAgentPoolProfile({
          ...resource.properties,
          name: leafName,
        }, profiles[existingIndex] ?? {}, {
          clusterVersion: parentResource.properties?.kubernetesVersion ?? parentResource.properties?.currentKubernetesVersion ?? null,
        });
        if (existingIndex >= 0) profiles[existingIndex] = materialized;
        else profiles.push(materialized);
        this.change(parentResource, { properties: { ...parentResource.properties, agentPoolProfiles: profiles } });
      }
    }
    return {
      resource: this.linked()(deepClone(resource)),
      created: !existing,
      asyncAccepted: Boolean(lifecycleSequence),
      asyncStatus: provisioningError ? 202 : deferredProvisioningError && !existing ? 201 : undefined,
      asyncResponseBody: Boolean(deferredProvisioningError && !provisioningError),
      deferredProvisioningError: deferredProvisioningError ? deepClone(deferredProvisioningError) : null,
    };
  }

  // Existence checks must not advance a provisioning sequence.
  hasResource({ subscriptionId, resourceGroupName, providerNamespace, typePath, scopeId = null }) {
    return this.resources.has(normalizeResourceId(subscriptionId, resourceGroupName, providerNamespace, typePath, scopeId).toLowerCase());
  }

  /** Writes the provisioning state a read at `now` returns onto a record with a provisioning sequence. True while the record is held. */
  #applyReadState(resource, lifecycleState, now) {
    const last = lifecycleState.provisioningSequence.length - 1;
    const held = lifecycleState.heldUntil > now;
    // A held resource follows the clock, not the number of reads.
    const index = held ? 0 : lifecycleState.heldUntil !== undefined ? last : Math.min(lifecycleState.readCount, last);
    resource.properties.provisioningState = lifecycleState.provisioningSequence[index];
    if (resource.type === 'Microsoft.ServiceBus/namespaces') {
      resource.properties.status = lifecycleState.provisioningSequence[index];
    }
    if (resource.type === 'Microsoft.EventHub/namespaces') {
      resource.properties.status = resource.properties.provisioningState === 'Succeeded' ? 'Active' : resource.properties.provisioningState;
    }
    // A site stopped through the stop action stays Stopped until it is started again.
    if (resource.type === 'Microsoft.Web/sites' && resource.properties.state !== 'Stopped') {
      resource.properties.state = index >= last ? 'Running' : 'Starting';
    }
    return held;
  }

  getResource({ subscriptionId, resourceGroupName, providerNamespace, typePath, scopeId = null }) {
    const id = normalizeResourceId(subscriptionId, resourceGroupName, providerNamespace, typePath, scopeId);
    const resource = this.resources.get(id.toLowerCase());
    if (!resource) return null;
    const lifecycleState = lifecycleStateFor(resource);
    if (lifecycleState?.provisioningSequence) {
      const { provisioningState } = resource.properties;
      if (!this.#applyReadState(resource, lifecycleState, this.clock.now())) lifecycleState.readCount += 1;
      if (resource.properties.provisioningState !== provisioningState) this.records?.recount(resource);
    }
    return this.linked()(deepClone(resource));
  }

  /** What completes copies of stored resources for one answer. See linked-properties.mjs. */
  linked(copy) { return linkedProperties(this.resources, copy); }

  resourceProvisioningState(route) {
    const id = normalizeResourceId(route.subscriptionId, route.resourceGroupName, route.providerNamespace, route.typePath, route.scopeId ?? null);
    const resource = this.resources.get(id.toLowerCase());
    return resource?.properties?.provisioningState ?? null;
  }

  /**
   * A stored record as it is once its provisioning has ended, deferred failure included, without changing the record.
   * A record without a provisioning sequence, or still held at `now`, is returned as stored. One whose provisioning
   * was already ended is returned as a read returns it, so changes made after the end are kept.
   */
  settledResource(resource, now = this.clock.now()) {
    const lifecycleState = lifecycleStateFor(resource);
    if (!lifecycleState?.provisioningSequence || lifecycleState.heldUntil > now) return resource;
    const settled = deepClone(resource);
    if (lifecycleState.ended) this.#applyReadState(settled, lifecycleState, now);
    else this.completeResourceAsync(settled, { error: lifecycleState.error ?? null });
    return settled;
  }

  completeResourceAsync(resource, { terminalStatus = null, error = null } = {}) {
    const lifecycleState = lifecycleStateFor(resource);
    // Provisioning ends once: a sweep or a second poll of the same operation must not undo what happened since.
    if (!lifecycleState?.provisioningSequence || lifecycleState.ended) return;
    const finalState = terminalStatus ?? lifecycleState.terminalStatus ?? lifecycleState.provisioningSequence.at(-1);
    if (resource.type === 'Microsoft.Authorization/roleAssignments' && finalState === 'Succeeded') {
      if (lifecycleState.nextGrantFields) Object.assign(resource.properties, lifecycleState.nextGrantFields);
      delete lifecycleState.nextGrantFields;
      delete resource.globalstack.retainedAssignment;
    }
    resource.properties.provisioningState = finalState;
    if (resource.type === 'Microsoft.ServiceBus/namespaces') {
      resource.properties.status = finalState;
    }
    if (resource.type === 'Microsoft.EventHub/namespaces') {
      resource.properties.status = finalState === 'Succeeded' ? 'Active' : finalState;
    }
    // A site stopped through the stop action stays Stopped until it is started again.
    if (resource.type === 'Microsoft.Web/sites' && resource.properties.state !== 'Stopped') {
      resource.properties.state = finalState === 'Succeeded' ? 'Running' : 'Stopped';
    }
    // Pools are stored as Succeeded; a later state set by the runtime, such as Scaling, is not overwritten by a successful end.
    if (finalState !== 'Succeeded' && resource.type === 'Microsoft.ContainerService/managedClusters' && Array.isArray(resource.properties.agentPoolProfiles)) {
      resource.properties.agentPoolProfiles = resource.properties.agentPoolProfiles.map(pool => ({
        ...pool,
        provisioningState: finalState,
      }));
    }
    if (error) {
      resource.properties.error = deepClone(error);
    }
    lifecycleState.readCount = lifecycleState.provisioningSequence.length - 1;
    // The read count cannot say this: a read after a hold's time has passed moves it too.
    lifecycleState.ended = true;
    this.records?.recount(resource);
  }

  /**
   * Keeps a stored resource in the non-terminal provisioning state `state` until the time `until` (milliseconds),
   * after which it ends as `terminalStatus`. Returns the resource, or null when it is not stored.
   */
  holdProvisioning(route, { state, until, terminalStatus = 'Succeeded', error = null }) {
    const key = normalizeResourceId(route.subscriptionId, route.resourceGroupName, route.providerNamespace, route.typePath, route.scopeId ?? null).toLowerCase();
    const resource = this.resources.get(key);
    if (!resource) return null;
    const hasStatus = ['Microsoft.ServiceBus/namespaces', 'Microsoft.EventHub/namespaces'].includes(resource.type);
    this.unrefused(() => this.change(resource, { properties: { ...resource.properties, provisioningState: state, ...(hasStatus ? { status: state } : {}) },
      globalstack: { ...resource.globalstack, lifecycleState: { provisioningSequence: [state, terminalStatus], readCount: 0, heldUntil: until, terminalStatus,
        ...(error ? { error: deepClone(error) } : {}) } } }));
    this.heldProvisioning.set(key, true);
    return deepClone(resource);
  }

  /** Keeps a stored resource readable as `Deleting` until the time `until`, when `remove` is run. A deletion that runs keeps its time. Returns what tells this deletion from a later one. */
  holdDeletion(route, { until, remove }) {
    const key = normalizeResourceId(route.subscriptionId, route.resourceGroupName, route.providerNamespace, route.typePath, route.scopeId ?? null).toLowerCase();
    if (!this.isDeleting(key) && this.holdProvisioning(route, { state: 'Deleting', until, terminalStatus: 'Deleting' })) this.heldProvisioning.set(key, remove);
    return this.heldProvisioning.get(key);
  }

  /** Ends every deletion that runs now. */
  endDeletions() {
    for (const [key, remove] of this.heldProvisioning) {
      if (!this.isDeleting(key)) continue;
      this.heldProvisioning.delete(key);
      remove();
    }
  }

  isDeleting(key) { return typeof this.heldProvisioning.get(key) === 'function'; }

  /** Finds the resources whose hold has not been ended yet, after the stored resources were replaced as a whole. */
  rebuildHeldProvisioning() {
    this.heldProvisioning.clear();
    for (const [key, resource] of this.resources) {
      const lifecycleState = lifecycleStateFor(resource);
      if (lifecycleState?.heldUntil !== undefined && !lifecycleState.ended) this.heldProvisioning.set(key, true);
    }
  }

  /** Ends every held resource whose time has passed, so lists and reads agree. */
  settleHeldProvisioning(now = this.clock.now()) {
    for (const [key, remove] of this.heldProvisioning) {
      const resource = this.resources.get(key);
      const lifecycleState = lifecycleStateFor(resource);
      if (lifecycleState?.heldUntil > now) continue;
      this.heldProvisioning.delete(key);
      if (typeof remove === 'function') remove();
      else if (lifecycleState?.heldUntil !== undefined) this.completeResourceAsync(resource, { terminalStatus: lifecycleState.terminalStatus, error: lifecycleState.error ?? null });
    }
  }

  clearAsyncOperations() {
    this.asyncOperations.clear();
    // The IDs in asyncOperations by how they end. One lasting iterator finds the oldest: a new one would first pass every deleted ID.
    const queue = (ids = new Set()) => ({ ids, order: ids.values() });
    this.operationQueues = { Succeeded: queue(), Failed: queue() };
  }

  registerAsyncOperation(operationId, { providerRoute, result }) {
    if (!operationId || !providerRoute) return;
    const resourceId = normalizeResourceId(
      providerRoute.subscriptionId,
      providerRoute.resourceGroupName,
      providerRoute.providerNamespace,
      providerRoute.typePath,
      providerRoute.scopeId ?? null,
    ).toLowerCase();
    const id = String(operationId).toLowerCase(), error = result?.operationError ?? result?.deferredProvisioningError;
    const terminalStatus = error ? 'Failed' : 'Succeeded';
    this.asyncOperations.set(id, {
      // A refused change leaves the stored resource as it is.
      resourceId: result?.operationError ? null : resourceId,
      terminalStatus,
      error: error ? deepClone(error) : null,
      retryAfterSeconds: result?.retryAfterSeconds ?? 0,
      ...(result?.deletion ? { deletion: result.deletion } : {}),
      ...(result?.until ? { until: result.until } : {}),
    });
    // Failed operations stay readable longer, and do not push out the others.
    const { ids, order } = this.operationQueues[terminalStatus];
    ids.add(id);
    // Two for each one added, so that the queue shrinks again after many ran at once.
    for (let left = 2; left && ids.size > (error ? 10_000 : 1000); left -= 1) {
      const oldest = order.next().value;
      ids.delete(oldest);
      // One that is not kept polls as Succeeded, unless it failed, so one that still runs goes to the back instead.
      if (!error && this.#runsUntil(this.asyncOperations.get(oldest)) > this.clock.now()) ids.add(oldest);
      else this.asyncOperations.delete(oldest);
    }
  }

  /** An operation that knows its own end does not follow a later hold of the resource, such as that of a deletion. */
  #runsUntil(operation) { return operation?.until ?? lifecycleStateFor(this.resources.get(operation?.resourceId))?.heldUntil; }

  asyncOperationStatus(operationId) {
    const operation = this.asyncOperations.get(String(operationId ?? '').toLowerCase());
    if (!operation) return null;
    // The resource can be a new one by now, so a deletion is asked for itself.
    if (operation.deletion) {
      return this.heldProvisioning.get(operation.resourceId) === operation.deletion ? { status: 'InProgress' }
        : { status: 'Succeeded', properties: { provisioningState: 'Succeeded' } };
    }
    const resource = this.resources.get(operation.resourceId);
    // The in-progress body is the one captured from Azure in fixtures/azure-scenario-captures/network-security-and-prefix.json.
    if (this.#runsUntil(operation) > this.clock.now()) return { status: 'InProgress' };
    // The hold ends the resource of an operation that knows its own end.
    if (resource && operation.until === undefined) {
      this.completeResourceAsync(resource, {
        terminalStatus: operation.terminalStatus,
        error: operation.error,
      });
    }
    return {
      status: operation.terminalStatus,
      properties: {
        provisioningState: operation.terminalStatus,
      },
      ...(operation.error ? { error: deepClone(operation.error) } : {}),
    };
  }

  completeAsyncProvisioning() {
    for (const resource of this.resources.values()) {
      const lifecycleState = lifecycleStateFor(resource);
      if (lifecycleState?.heldUntil > this.clock.now()) continue;
      this.completeResourceAsync(resource, {
        terminalStatus: lifecycleState?.terminalStatus ?? lifecycleState?.provisioningSequence?.at(-1),
        error: lifecycleState?.error ?? null,
      });
    }
  }

  #nextStorageSweep = 0;

  #trackTableCors(key, apiVersion, previous, next) {
    if (apiVersion !== '2024-01-01' || !Array.isArray(next)) {
      this.pendingTableCors.delete(key);
      return;
    }
    // A retry of an accepted write must not keep moving the visibility deadline.
    if (isDeepStrictEqual(previous, next)) return;
    const pending = this.pendingTableCors.get(key);
    const now = this.clock.now();
    const visible = pending?.until > now ? pending.rules : previous;
    // Azure returned the old rules at 11s and the new ones by 33s in our probes.
    // Approximate that window without delaying the PUT or blocking readers.
    this.pendingTableCors.set(key, { until: now + 30000, rules: structuredClone(Array.isArray(visible) ? visible : []) });
  }

  // Project only the ARM read. The committed resource and write response retain the accepted value.
  tableServiceRead(resource, apiVersion) {
    if (apiVersion !== '2024-01-01') return resource;
    const key = resource.id.toLowerCase();
    const pending = this.pendingTableCors.get(key);
    if (!pending) return resource;
    if (pending.until <= this.clock.now()) {
      this.pendingTableCors.delete(key);
      return resource;
    }
    return { ...resource, properties: { ...resource.properties, cors: { corsRules: structuredClone(pending.rules) } } };
  }

  #forgetStorageChildren(parent) {
    for (const id of this.pendingTableCors.keys()) {
      if (id === parent || id.startsWith(parent + '/')) this.pendingTableCors.delete(id);
    }
    for (const id of this.storageDeletions.keys()) {
      if (id.startsWith(`${parent}/`)) this.storageDeletions.delete(id);
    }
  }

  storageDeletionConflict(id, type) {
    const key = id.toLowerCase();
    const until = this.storageDeletions.get(key);
    if (until === undefined) return null;
    if (until > this.clock.now()) return storageReuse.get(type.toLowerCase())?.code ?? null;
    this.storageDeletions.delete(key);
    return null;
  }

  #recordStorageDeletion(key, delay) {
    const now = this.clock.now();
    if (now >= this.#nextStorageSweep) {
      for (const [id, until] of this.storageDeletions) {
        if (until <= now) this.storageDeletions.delete(id);
      }
      this.#nextStorageSweep = now + 30000;
    }
    this.storageDeletions.set(key, now + delay);
  }

  putDefaultRule({ id, resourceGroupName, apiVersion, location }) {
    const [, , subscriptionId, , , , providerNamespace, ...path] = id.split('/');
    this.putResource({ subscriptionId, resourceGroupName, providerNamespace, apiVersion,
      typePath: `${path.join('/')}/rules/$Default`,
      capability: capabilityForResourceType('Microsoft.ServiceBus/namespaces/topics/subscriptions/rules'),
      body: { location, properties: { filterType: 'SqlFilter', sqlFilter: { sqlExpression: '1=1' } } } });
  }

  deleteResource({ subscriptionId, resourceGroupName, providerNamespace, typePath, scopeId = null }, onRemove) {
    const id = normalizeResourceId(subscriptionId, resourceGroupName, providerNamespace, typePath, scopeId);
    const key = id.toLowerCase();
    const typeParts = typePath.split('/');
    const type = `${providerNamespace}/${typeParts.filter((_, index) => index % 2 === 0).join('/')}`;
    if (type === 'Microsoft.ContainerService/managedClusters/agentPools') {
      const parentTypePath = typeParts.slice(0, -2).join('/');
      const parentId = normalizeResourceId(subscriptionId, resourceGroupName, providerNamespace, parentTypePath, scopeId).toLowerCase();
      const parentResource = this.resources.get(parentId);
      if (parentResource) {
        this.change(parentResource, { properties: { ...parentResource.properties, agentPoolProfiles: (parentResource.properties?.agentPoolProfiles ?? [])
          .filter(pool => String(pool?.name ?? '').toLowerCase() !== String(typeParts.at(-1) ?? '').toLowerCase()) } });
      }
    }
    if ((type.toLowerCase() === 'microsoft.eventhub/namespaces/authorizationrules' && key.endsWith('/rootmanagesharedaccesskey'))
      || (type === 'Microsoft.ServiceBus/namespaces/topics/subscriptions/rules' && key.endsWith('/$default'))) {
      const parent = this.resources.get(key.split('/').slice(0, -2).join('/'));
      if (parent && !parent.globalstack?.rootRuleDeleted) this.change(parent, { globalstack: { ...parent.globalstack, rootRuleDeleted: true } });
    }
    const reuse = storageReuse.get(type.toLowerCase());
    if (reuse && this.resources.has(key)) this.#recordStorageDeletion(key, reuse.delay);
    if (!reuse && providerNamespace.toLowerCase() === 'microsoft.storage') this.#forgetStorageChildren(key);
    let deleted = false;
    if (type.toLowerCase() === 'microsoft.insights/privatelinkscopes/scopedresources') {
      if (!this.resources.has(key)) return false;
      for (const { id } of this.resources.linkedTo(key)) this.#removeResource(id.toLowerCase());
      this.#removeResource(key);
      deleted = true;
    } else {
      for (const resourceId of [...this.resources.keys()]) {
        if (resourceId === key || resourceId.startsWith(`${key}/`)) {
          onRemove?.(this.resources.get(resourceId));
          this.#removeResource(resourceId);
          deleted = true;
        }
      }
    }
    if (deleted) this.onceKept(() => this.scopeRemoved());
    return deleted;
  }

  listResources(subscriptionId, resourceGroupName) {
    const linked = this.linked(), prefix = `${normalizeResourceGroupId(subscriptionId, resourceGroupName).toLowerCase()}/providers/`;
    const members = this.resources instanceof GroupInventory ? this.resources.members(prefix) : null;
    if (members) return members.map(member => linked(deepClone(member)));
    return [...this.resources.values()]
      .filter(resource => resource.id.toLowerCase().startsWith(prefix))
      .map(resource => linked(deepClone(resource)));
  }

  /** Drops the deleted vault or secret `name`, or every one without a name, whose retention has ended. */
  expireDeleted(records, name) {
    for (const key of name === undefined ? records.keys() : [name]) {
      const { scheduledPurgeDate: seconds, properties } = records.get(key) ?? {};
      const date = properties?.scheduledPurgeDate;
      const deadline = typeof seconds === 'number' ? seconds * 1000 : typeof date === 'string' ? Date.parse(date) : NaN;
      // Deadlines are stored in whole seconds, rounded down.
      if (deadline + 1000 <= this.clock.now()) this.expired = records.delete(key);
    }
  }

  /** Replace a stored vault's access policies; returns the vault, or null when it does not exist. */
  setVaultAccessPolicies(route, accessPolicies) {
    const vault = this.resources.get(normalizeResourceId(route.subscriptionId, route.resourceGroupName, route.providerNamespace, route.typePath).toLowerCase());
    if (!vault) return null;
    this.change(vault, { properties: { ...vault.properties, accessPolicies: deepClone(accessPolicies) } });
    return deepClone(vault);
  }

  listSubscriptionRoleDefinitions(subscriptionId) {
    const prefix = `/subscriptions/${subscriptionId}/`.toLowerCase();
    return this.resources.ofType('Microsoft.Authorization/roleDefinitions')
      .filter(resource => resource.type.toLowerCase() === 'microsoft.authorization/roledefinitions' && resource.id.toLowerCase().startsWith(prefix))
      .map(({ globalstack: _diagnostics, ...resource }) => deepClone(resource));
  }

  /** When a resource was created and last written. A resource without a record gets the current time, once. */
  resourceTimestamps(resourceId) {
    const key = resourceId.toLowerCase();
    if (!this.resourceTimes.has(key)) { const now = this.nowIso(); this.resourceTimes.set(key, { createdTime: now, changedTime: now }); }
    return { ...this.resourceTimes.get(key) };
  }

  listSubscriptionResources(subscriptionId) {
    const linked = this.linked(), prefix = `/subscriptions/${subscriptionId}/resourcegroups/`.toLowerCase();
    return [...this.resources.values()].filter(resource => resource.id.toLowerCase().startsWith(prefix)).map(resource => linked(deepClone(resource)));
  }

  listSubscriptionResourcesByType(subscriptionId, resourceType) {
    const linked = this.linked(), prefix = `/subscriptions/${subscriptionId}/resourcegroups/`.toLowerCase();
    return this.resources.ofType(resourceType)
      .filter(resource => resource.id.toLowerCase().startsWith(prefix) && resource.type.toLowerCase() === resourceType.toLowerCase())
      .map(resource => linked(deepClone(resource)));
  }

  listResourcesByType({ subscriptionId, resourceGroupName, providerNamespace, typePath }) {
    const linked = this.linked(), rgPrefix = `${normalizeResourceGroupId(subscriptionId, resourceGroupName).toLowerCase()}/providers/`;
    const collectionPrefix = normalizeResourceId(subscriptionId, resourceGroupName, providerNamespace, typePath).toLowerCase();
    const collectionDepth = collectionPrefix.split('/').length;
    const typeParts = typePath.split('/');
    const resourceType = `${providerNamespace}/${typeParts.filter((_, index) => index % 2 === 0).join('/')}`;
    const records = resourceType.toLowerCase() === 'microsoft.insights/privatelinkscopes/scopedresources'
      ? this.resources.linkedTo(collectionPrefix) : this.resources.ofType(resourceType);
    return records
      .filter(resource => {
        const id = resource.id.toLowerCase();
        return id.startsWith(rgPrefix)
          && id.startsWith(`${collectionPrefix}/`)
          && id.split('/').length === collectionDepth + 1
          && resource.type.toLowerCase() === resourceType.toLowerCase();
      })
      .map(resource => linked(deepClone(resource)));
  }

  storeHubPolicies(resource, existing) {
    const policies = resource.properties.authorizationPolicies;
    const key = resource.id.toLowerCase();
    if (!policies?.length) {
      if (existing?.properties.authorizationPolicies?.length) this.serviceKeys.delete(key);
      return;
    }
    const prior = new Map(this.serviceKeys.get(key)?.value.map(policy => [policy.keyName, policy]));
    const value = policies.map(({ keyName, rights, primaryKey, secondaryKey }) => {
      const old = prior.get(keyName);
      return { keyName, rights, primaryKey: primaryKey ?? old?.primaryKey, secondaryKey: secondaryKey ?? old?.secondaryKey };
    });
    this.serviceKeys.set(key, { value });
    resource.properties.authorizationPolicies = policies.map(({ keyName, rights }) => ({ keyName, rights }));
  }

  regenerateRedisKey(resource, keyType) {
    const id = resource.id.toLowerCase();
    const keys = { ...this.listServiceKeys(resource), [keyType.toLowerCase() + 'Key']: this.random.bytes(32).toString('base64') };
    this.serviceKeys.set(id, keys);
    return keys;
  }

  listServiceKeys(resource) {
    const key = resource.id.toLowerCase();
    const secret = () => this.random.bytes(32).toString('base64');
    if (!this.serviceKeys.has(key)) {
      if (resource.type === 'Microsoft.Cache/redis') this.serviceKeys.set(key, { primaryKey: secret(), secondaryKey: secret() });
      if (resource.type === 'Microsoft.AppConfiguration/configurationStores') {
        const lastModified = this.nowIso();
        const value = [false, true].flatMap(readOnly => ['Primary', 'Secondary'].map(name => {
          const id = this.random.uuid(), value = secret();
          return { id, name, value, lastModified, readOnly,
            connectionString: `Endpoint=${resource.properties.endpoint};Id=${id};Secret=${value}` };
        }));
        this.serviceKeys.set(key, { value });
      }
      if (resource.type === 'Microsoft.Devices/IotHubs') {
        const defaults = { iothubowner: 'RegistryRead, RegistryWrite, ServiceConnect, DeviceConnect',
          service: 'ServiceConnect', device: 'DeviceConnect', registryRead: 'RegistryRead', registryReadWrite: 'RegistryRead, RegistryWrite' };
        this.serviceKeys.set(key, { value: Object.entries(defaults).map(([keyName, rights]) => ({ keyName, rights })) });
      }
    }
    const keys = this.serviceKeys.get(key);
    if (resource.type === 'Microsoft.Devices/IotHubs') {
      for (const policy of keys.value) {
        policy.primaryKey ??= secret();
        policy.secondaryKey ??= secret();
      }
    }
    return keys;
  }

  listEventGridTopicKeys(route) {
    const resource = this.getResource(route);
    if (!resource || resource.type !== 'Microsoft.EventGrid/topics') return null;
    return {
      key1: eventGridTopicKey(resource.id, 'key1'),
      key2: eventGridTopicKey(resource.id, 'key2'),
    };
  }

  searchKeyState(resource) {
    const id = resource.id.toLowerCase();
    if (!this.searchKeys.has(id)) {
      this.searchKeys.set(id, { primary: 0, secondary: 0, queryKeys: [{ name: null, key: searchKey(resource.id, 'query', 0) }], nextQuery: 1 });
    }
    return this.searchKeys.get(id);
  }

  searchService(route) {
    const resource = this.getResource(route);
    return resource?.type === 'Microsoft.Search/searchServices' ? resource : null;
  }

  listSearchAdminKeys(route) {
    const resource = this.searchService(route);
    if (!resource) return null;
    const state = this.searchKeyState(resource);
    return { primaryKey: searchKey(resource.id, 'primary', state.primary), secondaryKey: searchKey(resource.id, 'secondary', state.secondary) };
  }

  regenerateSearchAdminKey(route, keyKind) {
    const resource = this.searchService(route);
    if (!resource) return null;
    this.searchKeyState(resource)[keyKind] += 1;
    return this.listSearchAdminKeys(route);
  }

  listSearchQueryKeys(route) {
    const resource = this.searchService(route);
    return resource ? this.searchKeyState(resource).queryKeys.map(item => ({ ...item })) : null;
  }

  createSearchQueryKey(route, name) {
    const resource = this.searchService(route);
    if (!resource) return null;
    const state = this.searchKeyState(resource);
    const created = { name, key: searchKey(resource.id, 'query', state.nextQuery++) };
    state.queryKeys.push(created);
    return { ...created };
  }

  deleteSearchQueryKey(route, key) {
    const resource = this.searchService(route);
    if (!resource) return null;
    const state = this.searchKeyState(resource);
    const before = state.queryKeys.length;
    state.queryKeys = state.queryKeys.filter(item => item.key !== key);
    return state.queryKeys.length < before;
  }

  // 'admin', 'query' or null for an api-key presented to a deployed Search service.
  searchKeyAccess(resourceId, key) {
    const resource = this.resources.get(String(resourceId).toLowerCase());
    if (!resource || typeof key !== 'string' || !key) return null;
    const state = this.searchKeyState(resource);
    const matches = secretMatcher(key);
    if (matches(searchKey(resource.id, 'primary', state.primary)) || matches(searchKey(resource.id, 'secondary', state.secondary))) return 'admin';
    return state.queryKeys.some(item => matches(item.key)) ? 'query' : null;
  }

  listCognitiveServicesAccountKeys(route) {
    const resource = this.getResource(route);
    if (!resource || resource.type !== 'Microsoft.CognitiveServices/accounts') return null;
    if (resource.properties?.disableLocalAuth === true) return { localAuthDisabled: true };
    return { key1: cognitiveServicesAccountKey(resource.id, 'key1'), key2: cognitiveServicesAccountKey(resource.id, 'key2') };
  }

  // Null when the resource is missing or has no such action; { adminUserDisabled: true } for a registry without an admin user.
  listResourceAction(route, action) {
    const resource = this.getResource(route);
    if (!resource) return null;
    if (resource.type === 'Microsoft.ContainerRegistry/registries' && resource.properties?.adminUserEnabled !== true) return { adminUserDisabled: true };
    if (action === 'getfullurl') {
      if (!/^Microsoft\.EventGrid\/(systemTopics\/)?eventSubscriptions$/i.test(resource.type)) return null;
      const { destination, deliveryWithResourceIdentity } = resource.properties ?? {};
      const { endpointType, properties } = destination ?? deliveryWithResourceIdentity?.destination ?? {};
      const address = properties?.endpointUrl;
      return endpointType === 'WebHook' && typeof address === 'string' ? { endpointUrl: address } : { noFullUrl: true };
    }
    return listActionResultForResourceId(resource.id, action, { kind: resource.kind, at: this.nowIso() });
  }

  listStorageAccountKeys(route) {
    const resource = this.getResource(route);
    if (!resource || resource.type !== 'Microsoft.Storage/storageAccounts') return null;
    return {
      keys: [
        {
          keyName: 'key1',
          permissions: 'FULL',
          value: storageAccountKey(resource.id, 'key1'),
          creationTime: this.nowIso(),
        },
        {
          keyName: 'key2',
          permissions: 'FULL',
          value: storageAccountKey(resource.id, 'key2'),
          creationTime: this.nowIso(),
        },
      ],
    };
  }

  listOperationalInsightsWorkspaceSharedKeys(route) {
    const resource = this.getResource(route);
    if (!resource || resource.type !== 'Microsoft.OperationalInsights/workspaces') return null;
    return {
      primarySharedKey: operationalInsightsWorkspaceSharedKey(resource.id, 'primary'),
      secondarySharedKey: operationalInsightsWorkspaceSharedKey(resource.id, 'secondary'),
    };
  }

  listServiceBusNamespaceKeys(namespaceRoute, authorizationRuleName = 'RootManageSharedAccessKey') {
    const resource = this.getResource(namespaceRoute);
    if (!resource || resource.type !== 'Microsoft.ServiceBus/namespaces') return null;
    const keyName = authorizationRuleName.includes('/')
      ? authorizationRuleName.split('/').at(-1)
      : authorizationRuleName;
    const endpoint = `sb://${resource.name}.servicebus.windows.net/`;
    const primaryKey = serviceBusNamespacePrimaryKey(resource.id, keyName);
    const secondaryKey = serviceBusNamespaceSecondaryKey(resource.id, keyName);
    return {
      keyName,
      primaryKey,
      secondaryKey,
      primaryConnectionString: `Endpoint=${endpoint};SharedAccessKeyName=${keyName};SharedAccessKey=${primaryKey}`,
      secondaryConnectionString: `Endpoint=${endpoint};SharedAccessKeyName=${keyName};SharedAccessKey=${secondaryKey}`,
      aliasPrimaryConnectionString: '',
      aliasSecondaryConnectionString: '',
    };
  }

  listAksCredentials(route, role = 'user') {
    const resource = this.getResource(route);
    if (!resource || resource.type !== 'Microsoft.ContainerService/managedClusters') return null;
    const clusterName = resource.name;
    const userName = role === 'admin' ? 'clusterAdmin' : 'clusterUser';
    const token = aksKubeToken(resource.id, role, resource.properties?.credentialGeneration ?? 0);
    const kubeconfig = [
      'apiVersion: v1',
      'kind: Config',
      'clusters:',
      `- name: ${clusterName}`,
      '  cluster:',
      `    server: https://${resource.properties.fqdn}`,
      '    certificate-authority-data: Z2xvYmFsc3RhY2stbG9jYWwtYWtzLWNh',
      'contexts:',
      `- name: ${userName}`,
      '  context:',
      `    cluster: ${clusterName}`,
      `    user: ${userName}`,
      `current-context: ${userName}`,
      'users:',
      `- name: ${userName}`,
      '  user:',
      `    token: ${token}`,
      '',
    ].join('\n');
    return {
      kubeconfigs: [
        {
          name: userName,
          value: Buffer.from(kubeconfig).toString('base64'),
        },
      ],
    };
  }

  updateAksRuntimePoolState(clusterId, poolName, updates = {}) {
    const normalizedClusterId = String(clusterId ?? '').toLowerCase();
    const normalizedPoolName = String(poolName ?? '').toLowerCase();
    if (!normalizedClusterId || !normalizedPoolName) return false;
    const cluster = this.resources.get(normalizedClusterId);
    if (!cluster || cluster.type !== 'Microsoft.ContainerService/managedClusters') return false;
    const childId = `${cluster.id}/agentPools/${poolName}`.toLowerCase();
    const child = this.resources.get(childId);

    const applyUpdates = (target, record) => {
      if (!target?.properties) return;
      const before = JSON.stringify(target.properties);
      if (Object.hasOwn(updates, 'count')) target.properties.count = updates.count;
      if (Object.hasOwn(updates, 'enableAutoScaling')) target.properties.enableAutoScaling = updates.enableAutoScaling;
      if (Object.hasOwn(updates, 'minCount')) target.properties.minCount = updates.minCount;
      if (Object.hasOwn(updates, 'maxCount')) target.properties.maxCount = updates.maxCount;
      if (Object.hasOwn(updates, 'provisioningState')) target.properties.provisioningState = updates.provisioningState;
      if (Object.hasOwn(updates, 'powerState')) target.properties.powerState = deepClone(updates.powerState);
      if (Object.hasOwn(updates, 'nodeImageVersion')) target.properties.nodeImageVersion = updates.nodeImageVersion;
      if (Object.hasOwn(updates, 'orchestratorVersion')) target.properties.orchestratorVersion = updates.orchestratorVersion;
      // The runtime reports a pool again and again, mostly as it was.
      if (JSON.stringify(target.properties) !== before) this.touch(record);
    };

    const profiles = Array.isArray(cluster.properties?.agentPoolProfiles)
      ? cluster.properties.agentPoolProfiles
      : [];
    const profile = profiles.find(item => String(item?.name ?? '').toLowerCase() === normalizedPoolName);
    if (!profile) return false;
    applyUpdates({ properties: profile }, cluster);
    if (child) applyUpdates(child, child);
    return true;
  }

  aksUpgradeProfile(route) {
    const resource = this.getResource(route);
    if (!resource || resource.type !== 'Microsoft.ContainerService/managedClusters') return null;
    const currentVersion = resource.properties?.currentKubernetesVersion ?? resource.properties?.kubernetesVersion ?? '1.29.2';
    const nextMinor = (() => {
      const [majorRaw, minorRaw] = String(currentVersion).split('.');
      const major = Number(majorRaw) || 1;
      const minor = Number(minorRaw) || 29;
      return `${major}.${minor + 1}.0`;
    })();
    const poolProfiles = (resource.properties?.agentPoolProfiles ?? []).map(pool => ({
      name: pool.name,
      kubernetesVersion: pool.orchestratorVersion ?? currentVersion,
      osType: pool.osType ?? 'Linux',
      upgrades: [
        {
          kubernetesVersion: nextMinor,
          isPreview: false,
        },
      ],
    }));
    return {
      id: `${resource.id}/upgradeProfiles/default`,
      name: 'default',
      type: 'Microsoft.ContainerService/managedClusters/upgradeProfiles',
      properties: {
        controlPlaneProfile: {
          kubernetesVersion: currentVersion,
          osType: 'Linux',
          upgrades: [
            {
              kubernetesVersion: nextMinor,
              isPreview: false,
            },
          ],
        },
        agentPoolProfiles: poolProfiles,
      },
    };
  }

  resetAksServicePrincipalProfile(route, body = {}) {
    const id = normalizeResourceId(route.subscriptionId, route.resourceGroupName, route.providerNamespace, route.typePath, route.scopeId ?? null);
    const resource = this.resources.get(id.toLowerCase());
    if (!resource || resource.type !== 'Microsoft.ContainerService/managedClusters') return null;
    if (resource.properties?.identityProfile || resource.identity?.type === 'SystemAssigned' || resource.identity?.type === 'UserAssigned') {
      return {
        error: {
          status: 400,
          code: 'BadRequest',
          message: 'Reset service principal profile cannot be performed on a managed identity cluster.',
        },
      };
    }
    const clientId = String(body.clientId ?? body.properties?.clientId ?? '').trim();
    if (!clientId) {
      return {
        error: {
          status: 400,
          code: 'InvalidParameter',
          message: 'AKS resetServicePrincipalProfile requires clientId.',
        },
      };
    }
    this.change(resource, { properties: { ...resource.properties, provisioningState: 'Succeeded', servicePrincipalProfile: {
      ...(resource.properties.servicePrincipalProfile ?? {}),
      clientId,
      secret: body.secret ?? body.properties?.secret ?? resource.properties.servicePrincipalProfile?.secret ?? null,
    } } });
    return deepClone(resource);
  }

  rotateAksClusterCertificates(route) {
    const id = normalizeResourceId(route.subscriptionId, route.resourceGroupName, route.providerNamespace, route.typePath, route.scopeId ?? null);
    const resource = this.resources.get(id.toLowerCase());
    if (!resource || resource.type !== 'Microsoft.ContainerService/managedClusters') return null;
    resource.properties.credentialGeneration = Number(resource.properties?.credentialGeneration ?? 0) + 1;
    resource.properties.provisioningState = 'Succeeded';
    resource.properties.certificateRotation = {
      generation: resource.properties.credentialGeneration,
      lastRotatedAt: this.nowIso(),
    };
    this.touch(resource);
    return deepClone(resource);
  }

  upgradeAksAgentPoolNodeImage(route) {
    const typeParts = String(route?.typePath ?? '').split('/');
    if (typeParts.length !== 4 || typeParts[0] !== 'managedClusters' || typeParts[2] !== 'agentPools') return null;
    const poolName = typeParts[3];
    const childId = normalizeResourceId(route.subscriptionId, route.resourceGroupName, route.providerNamespace, route.typePath, route.scopeId ?? null);
    const child = this.resources.get(childId.toLowerCase());
    const clusterRoute = {
      ...route,
      typePath: `managedClusters/${typeParts[1]}`,
    };
    const clusterId = normalizeResourceId(clusterRoute.subscriptionId, clusterRoute.resourceGroupName, clusterRoute.providerNamespace, clusterRoute.typePath, clusterRoute.scopeId ?? null);
    const cluster = this.resources.get(clusterId.toLowerCase());
    if (!cluster || cluster.type !== 'Microsoft.ContainerService/managedClusters') return null;
    const pool = (cluster.properties?.agentPoolProfiles ?? [])
      .find(item => String(item?.name ?? '').toLowerCase() === String(poolName).toLowerCase());
    if (!pool) return null;
    const nextImage = aksNextNodeImageVersion(pool.nodeImageVersion);
    pool.nodeImageVersion = nextImage;
    pool.provisioningState = 'Succeeded';
    this.touch(cluster);
    if (child?.properties) {
      child.properties.nodeImageVersion = nextImage;
      child.properties.provisioningState = 'Succeeded';
      this.touch(child);
    }
    return deepClone(child ?? {
      id: `${cluster.id}/agentPools/${poolName}`,
      name: poolName,
      type: 'Microsoft.ContainerService/managedClusters/agentPools',
      location: cluster.location,
      properties: pool,
    });
  }

  exportSnapshot() {
    return {
      subscriptionId: this.subscriptionId,
      resourceGroups: [...this.resourceGroups.values()],
      resources: [...this.resources.values()],
      calls: this.calls,
    };
  }
}
