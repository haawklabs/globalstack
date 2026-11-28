// Enterprise AI gateway scenario. One resource-group deployment, the same source for Azure and GlobalStack.
// Teams reach models only through API Management; the gateway uses its managed identity and teams never hold model keys.
param location string = resourceGroup().location
param runId string
@maxLength(12)
param serviceName string
param entraTenantId string
@description('Application ID that team callers request tokens for (shared by the three teams; no directory writes).')
param apiAudience string
@description('Teams: [{ name, principalId, tokensPerMinute, hourlyTokenQuota, models: [model names] }].')
param teams array
param registryName string
param imageReference string
param stubIdentityName string = '${serviceName}-stubs'
@secure()
param stubControlKey string
@description('Shared model account in this resource group; never created or written by this template.')
param openaiAccountName string = 'gsscenarioopenai'
param chatDeployment string = 'chat'
param embeddingDeployment string = 'embed'
@description('Owner-created low-capacity chat deployment used as spillover.')
param spilloverDeployment string = 'chat-spill'
param openaiApiVersion string = '2024-10-21'
@description('Lowest v2 tier with AI gateway policies, backend pools, external cache, MCP servers and VNet integration.')
param apimSku string = 'StandardV2'
param redisSku string = 'Balanced_B0'
param redisHighAvailability string = 'Disabled'
param privateNetworking bool = false
@description('Rollout pool weights; a zero weight leaves that member out of the pool.')
param incumbentWeight int = 100
param candidateWeight int = 0
param breakerTripDuration string = 'PT1M'
param breakerFailureCount int = 1
param backendRetryCount int = 2
param semanticCacheScoreThreshold string = '0.05'
param semanticCacheSeconds int = 900
param contentSafetyThreshold int = 2
param logRetentionDays int = 30
param logDailyCapGb int = 1
param inventoryRevisionSuffix string = 'r1'
param inventoryBroken bool = false

var tags = { project: 'globalstack-production-scenarios', run: runId }
var roles = {
  acrPull: '7f951dda-4ed3-4680-a7ca-43fe172d538d'
  cognitiveUser: 'a97b65f3-24c7-4388-baec-2e87135dc908'
  openaiUser: '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd'
}
// Model name in the request body -> backend (single or pool). The candidate and cache-probe models are stubs.
var modelRoutes = {
  'gpt-4.1-mini': 'chat-pool'
  'gpt-4.1-mini-spill': 'chat-spill'
  'gpt-4.1-mini-rollout': 'rollout-pool'
  'text-embedding-3-small': 'embed'
  candidate: 'candidate'
  'cache-probe': 'cache-probe'
}

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = {
  name: registryName
}
resource stubIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: stubIdentityName
}
resource pull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: registry
  name: guid(registry.id, stubIdentity.id, roles.acrPull)
  properties: { principalId: stubIdentity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.acrPull) }
}
resource openai 'Microsoft.CognitiveServices/accounts@2024-10-01' existing = {
  name: openaiAccountName
}

// Networking (off by default; the local runner turns it on, PRIVATE_NETWORKING=0 runs the public variant).
resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = if (privateNetworking) {
  name: '${serviceName}-vnet'
  location: location
  tags: tags
  properties: {
    addressSpace: { addressPrefixes: ['10.40.0.0/16'] }
    subnets: [
      { name: 'apim', properties: { addressPrefix: '10.40.1.0/24', delegations: [{ name: 'web', properties: { serviceName: 'Microsoft.Web/serverFarms' } }] } }
      { name: 'apps', properties: { addressPrefix: '10.40.2.0/23', delegations: [{ name: 'aca', properties: { serviceName: 'Microsoft.App/environments' } }] } }
      { name: 'endpoints', properties: { addressPrefix: '10.40.4.0/24' } }
    ]
  }
}
var apimSubnetId = resourceId('Microsoft.Network/virtualNetworks/subnets', '${serviceName}-vnet', 'apim')
var appsSubnetId = resourceId('Microsoft.Network/virtualNetworks/subnets', '${serviceName}-vnet', 'apps')
var endpointsSubnetId = resourceId('Microsoft.Network/virtualNetworks/subnets', '${serviceName}-vnet', 'endpoints')

resource workspace 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${serviceName}-logs'
  location: location
  tags: tags
  properties: { sku: { name: 'PerGB2018' }, retentionInDays: logRetentionDays, workspaceCapping: { dailyQuotaGb: logDailyCapGb } }
}
// LLM request logs keep the registered retention explicitly rather than inheriting the workspace default.
resource llmLogTable 'Microsoft.OperationalInsights/workspaces/tables@2022-10-01' = {
  parent: workspace
  name: 'ApiManagementGatewayLlmLog'
  properties: { retentionInDays: logRetentionDays, totalRetentionInDays: logRetentionDays }
}
resource insights 'Microsoft.Insights/components@2020-02-02' = {
  name: '${serviceName}-insights'
  location: location
  tags: tags
  kind: 'web'
  properties: { Application_Type: 'web', WorkspaceResourceId: workspace.id, IngestionMode: 'LogAnalytics' }
}

resource safety 'Microsoft.CognitiveServices/accounts@2024-10-01' = {
  name: '${serviceName}-safety'
  location: location
  tags: tags
  kind: 'ContentSafety'
  sku: { name: 'S0' }
  properties: { customSubDomainName: '${serviceName}-safety', disableLocalAuth: true, publicNetworkAccess: privateNetworking ? 'Disabled' : 'Enabled' }
}

// Azure Managed Redis backs the semantic cache. APIM's external cache needs an access key: a recorded exception.
resource redis 'Microsoft.Cache/redisEnterprise@2025-07-01' = {
  name: '${serviceName}-redis'
  location: location
  tags: tags
  sku: { name: redisSku }
  properties: { minimumTlsVersion: '1.2', highAvailability: redisHighAvailability, publicNetworkAccess: privateNetworking ? 'Disabled' : 'Enabled' }
}
resource redisDatabase 'Microsoft.Cache/redisEnterprise/databases@2025-07-01' = {
  parent: redis
  name: 'default'
  properties: { clientProtocol: 'Encrypted', port: 10000, clusteringPolicy: 'EnterpriseCluster', evictionPolicy: 'NoEviction', modules: [{ name: 'RediSearch' }], accessKeysAuthentication: 'Enabled' }
}

var privateTargets = privateNetworking ? [
  { name: 'redis', id: redis.id, group: 'redisEnterprise', zone: 'privatelink.redis.azure.net' }
  { name: 'safety', id: safety.id, group: 'account', zone: 'privatelink.cognitiveservices.azure.com' }
] : []
resource zones 'Microsoft.Network/privateDnsZones@2024-06-01' = [for target in privateTargets: {
  name: target.zone
  location: 'global'
  tags: tags
}]
resource zoneLinks 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2024-06-01' = [for (target, i) in privateTargets: {
  parent: zones[i]
  name: '${serviceName}-link'
  location: 'global'
  properties: { virtualNetwork: { id: vnet.id }, registrationEnabled: false }
}]
resource endpoints 'Microsoft.Network/privateEndpoints@2024-05-01' = [for target in privateTargets: {
  name: '${serviceName}-${target.name}-pe'
  location: location
  tags: tags
  properties: { subnet: { id: endpointsSubnetId }, privateLinkServiceConnections: [{ name: target.name, properties: { privateLinkServiceId: target.id, groupIds: [target.group] } }] }
  dependsOn: [vnet]
}]
resource endpointZones 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = [for (target, i) in privateTargets: {
  parent: endpoints[i]
  name: 'default'
  properties: { privateDnsZoneConfigs: [{ name: target.name, properties: { privateDnsZoneId: zones[i].id } }] }
}]

// API Management with a system-assigned identity (the semantic cache's embeddings call only supports that).
resource apim 'Microsoft.ApiManagement/service@2024-05-01' = {
  name: '${serviceName}-apim'
  location: location
  tags: tags
  sku: { name: apimSku, capacity: 1 }
  identity: { type: 'SystemAssigned' }
  properties: privateNetworking ? { publisherEmail: 'noreply@example.com', publisherName: 'GlobalStack scenario', virtualNetworkType: 'External', virtualNetworkConfiguration: { subnetResourceId: apimSubnetId } }
    : { publisherEmail: 'noreply@example.com', publisherName: 'GlobalStack scenario' }
  dependsOn: privateNetworking ? [vnet] : []
}
// Cognitive Services OpenAI User for the gateway identity on the shared account (removed by run cleanup).
resource modelAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: openai
  name: guid(openai.id, apim.id, roles.openaiUser)
  properties: { principalId: apim.identity.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.openaiUser) }
}
resource safetyGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: safety
  name: guid(safety.id, apim.id, roles.cognitiveUser)
  properties: { principalId: apim.identity.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.cognitiveUser) }
}

// Stub backends on Container Apps: fault stub, deterministic candidate model and the inventory REST API.
resource environment 'Microsoft.App/managedEnvironments@2025-01-01' = {
  name: '${serviceName}-env'
  location: location
  tags: tags
  properties: privateNetworking ? { vnetConfiguration: { infrastructureSubnetId: appsSubnetId, internal: true }, workloadProfiles: [{ name: 'Consumption', workloadProfileType: 'Consumption' }] } : {}
  dependsOn: privateNetworking ? [vnet] : []
}
var stubApps = [
  { name: 'fault', role: 'fault', stubName: 'fault-stub', suffix: 'r1', broken: false }
  { name: 'cand', role: 'candidate', stubName: 'candidate', suffix: 'r1', broken: false }
  { name: 'inv', role: 'inventory', stubName: 'inventory', suffix: inventoryRevisionSuffix, broken: inventoryBroken }
]
resource apps 'Microsoft.App/containerApps@2025-01-01' = [for stub in stubApps: {
  name: '${serviceName}-${stub.name}'
  location: location
  tags: tags
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${stubIdentity.id}': {} } }
  properties: {
    managedEnvironmentId: environment.id
    configuration: {
      activeRevisionsMode: 'Single'
      registries: [{ server: registry.properties.loginServer, identity: stubIdentity.id }]
      secrets: [{ name: 'control-key', value: stubControlKey }]
      ingress: { external: true, targetPort: 8080, transport: 'http', allowInsecure: false }
    }
    template: {
      revisionSuffix: stub.suffix
      containers: [{
        name: 'stub'
        image: imageReference
        resources: { cpu: json('0.25'), memory: '0.5Gi' }
        env: [
          { name: 'PORT', value: '8080' }
          { name: 'STUB_ROLE', value: stub.role }
          { name: 'STUB_NAME', value: stub.stubName }
          { name: 'STUB_BROKEN', value: string(stub.broken) }
          { name: 'APP_REVISION', value: stub.suffix }
          { name: 'TENANT_ID', value: entraTenantId }
          { name: 'GATEWAY_PRINCIPAL_IDS', value: apim.identity.principalId }
          { name: 'STUB_CONTROL_KEY', secretRef: 'control-key' }
        ]
        probes: [
          { type: 'Startup', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 3, timeoutSeconds: 2, failureThreshold: 40 }
          { type: 'Readiness', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 5, timeoutSeconds: 2, failureThreshold: 3 }
        ]
      }]
      scale: { minReplicas: 1, maxReplicas: 1 }
    }
  }
  dependsOn: [pull]
}]
// Container App FQDNs follow the environment's default domain; written out because the local runtime does not index copy loops.
var faultFqdn = '${serviceName}-fault.${environment.properties.defaultDomain}'
var candidateFqdn = '${serviceName}-cand.${environment.properties.defaultDomain}'
var inventoryFqdn = '${serviceName}-inv.${environment.properties.defaultDomain}'

// Backends. The primary chat deployment carries the circuit breaker; the pool spills to the low-capacity deployment.
var modelBase = '${openai.properties.endpoint}openai/deployments'
// One resource per backend: the local deployment runtime does not index object literals inside copy loops.
resource chatPrimary 'Microsoft.ApiManagement/service/backends@2024-06-01-preview' = {
  parent: apim
  name: 'chat-primary'
  properties: { url: '${modelBase}/${chatDeployment}', protocol: 'http', circuitBreaker: { rules: [{
    name: 'primary-breaker'
    failureCondition: { count: breakerFailureCount, interval: 'PT10S', statusCodeRanges: [{ min: 429, max: 429 }, { min: 500, max: 599 }] }
    tripDuration: breakerTripDuration
    acceptRetryAfter: true
  }] } }
}
resource chatSpill 'Microsoft.ApiManagement/service/backends@2024-06-01-preview' = {
  parent: apim
  name: 'chat-spill'
  properties: { url: '${modelBase}/${spilloverDeployment}', protocol: 'http' }
}
resource embedBackend 'Microsoft.ApiManagement/service/backends@2024-06-01-preview' = {
  parent: apim
  name: 'embed'
  properties: { url: '${modelBase}/${embeddingDeployment}', protocol: 'http' }
}
resource embedCache 'Microsoft.ApiManagement/service/backends@2024-06-01-preview' = {
  parent: apim
  name: 'embed-cache'
  properties: { url: '${modelBase}/${embeddingDeployment}/embeddings', protocol: 'http' }
}
resource responsesBackend 'Microsoft.ApiManagement/service/backends@2024-06-01-preview' = {
  parent: apim
  name: 'responses'
  properties: { url: '${openai.properties.endpoint}openai/v1', protocol: 'http' }
}
resource candidateBackend 'Microsoft.ApiManagement/service/backends@2024-06-01-preview' = {
  parent: apim
  name: 'candidate'
  properties: { url: 'https://${candidateFqdn}/openai/deployments/candidate', protocol: 'http' }
}
resource cacheProbeBackend 'Microsoft.ApiManagement/service/backends@2024-06-01-preview' = {
  parent: apim
  name: 'cache-probe'
  properties: { url: 'https://${candidateFqdn}/openai/deployments/cache-probe', protocol: 'http' }
}
resource inventoryBackend 'Microsoft.ApiManagement/service/backends@2024-06-01-preview' = {
  parent: apim
  name: 'inventory'
  properties: { url: 'https://${inventoryFqdn}/inventory', protocol: 'http' }
}
resource safetyBackend 'Microsoft.ApiManagement/service/backends@2024-06-01-preview' = {
  parent: apim
  name: 'content-safety'
  properties: { url: safety.properties.endpoint, protocol: 'http', credentials: { managedIdentity: { resource: 'https://cognitiveservices.azure.com' } } }
  dependsOn: [safetyGrant]
}
resource chatPool 'Microsoft.ApiManagement/service/backends@2024-06-01-preview' = {
  parent: apim
  name: 'chat-pool'
  properties: { description: 'Primary plus spillover', type: 'Pool', pool: { services: [{ id: chatPrimary.id, priority: 1, weight: 1 }, { id: chatSpill.id, priority: 2, weight: 1 }] } }
}
resource rolloutPool 'Microsoft.ApiManagement/service/backends@2024-06-01-preview' = {
  parent: apim
  name: 'rollout-pool'
  properties: { description: 'Rollout pool, candidate weight ${candidateWeight}', type: 'Pool', pool: { services: candidateWeight == 0 ? [{ id: chatPrimary.id, priority: 1, weight: incumbentWeight }]
    : incumbentWeight == 0 ? [{ id: candidateBackend.id, priority: 1, weight: candidateWeight }]
    : [{ id: chatPrimary.id, priority: 1, weight: incumbentWeight }, { id: candidateBackend.id, priority: 1, weight: candidateWeight }] } }
}

resource externalCache 'Microsoft.ApiManagement/service/caches@2024-05-01' = {
  parent: apim
  name: 'default'
  properties: {
    description: 'Azure Managed Redis semantic cache'
    useFromLocation: 'default'
    connectionString: '${redis.properties.hostName}:10000,password=${redisDatabase.listKeys().primaryKey},ssl=True,abortConnect=False'
    resourceId: '${az.environment().resourceManager}subscriptions/${subscription().subscriptionId}/resourceGroups/${resourceGroup().name}/providers/Microsoft.Cache/redisEnterprise/${redis.name}'
  }
}

// Telemetry: token metrics to Application Insights, gateway and LLM logs to Log Analytics.
resource insightsLogger 'Microsoft.ApiManagement/service/loggers@2024-05-01' = {
  parent: apim
  name: 'insights'
  properties: { loggerType: 'applicationInsights', resourceId: insights.id, credentials: { connectionString: insights.properties.ConnectionString } }
}
resource monitorLogger 'Microsoft.ApiManagement/service/loggers@2024-05-01' = {
  parent: apim
  name: 'azuremonitor'
  properties: { loggerType: 'azureMonitor', isBuffered: true }
}
resource insightsDiagnostic 'Microsoft.ApiManagement/service/diagnostics@2024-05-01' = {
  parent: apim
  name: 'applicationinsights'
  properties: { loggerId: insightsLogger.id, alwaysLog: 'allErrors', httpCorrelationProtocol: 'W3C', verbosity: 'information', metrics: true, sampling: { samplingType: 'fixed', percentage: 100 } }
}
resource monitorDiagnostic 'Microsoft.ApiManagement/service/diagnostics@2024-06-01-preview' = {
  parent: apim
  name: 'azuremonitor'
  properties: {
    loggerId: monitorLogger.id
    verbosity: 'information'
    sampling: { samplingType: 'fixed', percentage: 100 }
    largeLanguageModel: { logs: 'enabled', requests: { messages: 'all', maxSizeInBytes: 262144 }, responses: { messages: 'all', maxSizeInBytes: 262144 } }
  }
}
resource apimLogs 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  scope: apim
  name: 'gateway-logs'
  properties: { workspaceId: workspace.id, logAnalyticsDestinationType: 'Dedicated', logs: [{ category: 'GatewayLogs', enabled: true }, { category: 'GatewayLlmLogs', enabled: true }] }
}

// The OpenAI v1-compatible API. Model routing, identity, safety and metrics at API scope; cache and rewrites per operation.
// Mirrors modelRoutes; written out because the local deployment runtime does not evaluate lambdas.
var routeWhens = '<when condition="@((string)context.Variables[&quot;model&quot;] == &quot;gpt-4.1-mini&quot;)"><set-variable name="backendId" value="chat-pool" /></when><when condition="@((string)context.Variables[&quot;model&quot;] == &quot;gpt-4.1-mini-spill&quot;)"><set-variable name="backendId" value="chat-spill" /></when><when condition="@((string)context.Variables[&quot;model&quot;] == &quot;gpt-4.1-mini-rollout&quot;)"><set-variable name="backendId" value="rollout-pool" /></when><when condition="@((string)context.Variables[&quot;model&quot;] == &quot;text-embedding-3-small&quot;)"><set-variable name="backendId" value="embed" /></when><when condition="@((string)context.Variables[&quot;model&quot;] == &quot;candidate&quot;)"><set-variable name="backendId" value="candidate" /></when><when condition="@((string)context.Variables[&quot;model&quot;] == &quot;cache-probe&quot;)"><set-variable name="backendId" value="cache-probe" /></when>'
var apiPolicyTemplate = '''<policies>
  <inbound>
    <base />
    <set-header name="api-key" exists-action="delete" />
    <set-variable name="model" value="@((string)context.Request.Body.As&lt;JObject&gt;(preserveContent: true)[&quot;model&quot;])" />
    <choose>{routes}<otherwise><return-response><set-status code="404" reason="Not Found" /><set-header name="content-type" exists-action="override"><value>application/json</value></set-header><set-body>{"error":{"code":"model_not_found","message":"The requested model is not registered on this gateway."}}</set-body></return-response></otherwise></choose>
    <set-backend-service backend-id="@((string)context.Variables[&quot;backendId&quot;])" />
    <authentication-managed-identity resource="https://cognitiveservices.azure.com" />
    <llm-content-safety backend-id="content-safety" shield-prompt="true">
      <categories output-type="EightSeverityLevels">
        <category name="Hate" threshold="{safety}" />
        <category name="SelfHarm" threshold="{safety}" />
        <category name="Sexual" threshold="{safety}" />
        <category name="Violence" threshold="{safety}" />
      </categories>
    </llm-content-safety>
    <llm-emit-token-metric namespace="ai-gateway">
      <dimension name="Team" value="@(context.Product?.Id)" />
      <dimension name="Model" value="@((string)context.Variables[&quot;model&quot;])" />
      <dimension name="Probe" value="@(context.Request.Headers.GetValueOrDefault(&quot;x-gw-probe&quot;, &quot;none&quot;))" />
    </llm-emit-token-metric>
  </inbound>
  <backend>
    <retry condition="@(context.Response.StatusCode == 429 || context.Response.StatusCode &gt;= 500)" count="{retries}" interval="1" first-fast-retry="true">
      <forward-request buffer-request-body="true" buffer-response="false" />
    </retry>
  </backend>
  <outbound>
    <base />
    <set-header name="x-correlation-id" exists-action="override"><value>@(context.RequestId.ToString())</value></set-header>
    <set-header name="x-gw-backend" exists-action="override"><value>@((string)context.Variables[&quot;backendId&quot;])</value></set-header>
  </outbound>
  <on-error><base /></on-error>
</policies>'''
resource api 'Microsoft.ApiManagement/service/apis@2024-05-01' = {
  parent: apim
  name: 'ai-gateway'
  properties: { displayName: 'AI gateway (OpenAI v1 compatible)', path: 'ai', protocols: ['https'], subscriptionRequired: true, serviceUrl: '${openai.properties.endpoint}openai' }
}
resource apiPolicy 'Microsoft.ApiManagement/service/apis/policies@2024-05-01' = {
  parent: api
  name: 'policy'
  properties: { format: 'rawxml', value: replace(replace(replace(apiPolicyTemplate, '{routes}', routeWhens), '{safety}', string(contentSafetyThreshold)), '{retries}', string(backendRetryCount)) }
  dependsOn: [chatPrimary, chatSpill, embedBackend, embedCache, responsesBackend, candidateBackend, cacheProbeBackend, inventoryBackend, safetyBackend, chatPool, rolloutPool, insightsDiagnostic]
}
var cachePolicy = '''<llm-semantic-cache-lookup score-threshold="{score}" embeddings-backend-id="embed-cache" embeddings-backend-auth="system-assigned" ignore-system-messages="true" max-message-count="10">
      <vary-by>@(context.Product?.Id)</vary-by>
      <vary-by>@((string)context.Variables[&quot;model&quot;])</vary-by>
      <vary-by>@(context.Request.Headers.GetValueOrDefault(&quot;x-eval-run&quot;,&quot;&quot;))</vary-by>
    </llm-semantic-cache-lookup>'''
var operations = [
  { name: 'chat-completions', urlTemplate: '/v1/chat/completions', inbound: '<rewrite-uri template="/chat/completions?api-version=${openaiApiVersion}" copy-unmatched-params="false" />${replace(cachePolicy, '{score}', semanticCacheScoreThreshold)}'
    outbound: '<choose><when condition="@(context.Response.StatusCode == 200)"><llm-semantic-cache-store duration="${semanticCacheSeconds}" /></when></choose>' }
  { name: 'embeddings', urlTemplate: '/v1/embeddings', inbound: '<rewrite-uri template="/embeddings?api-version=${openaiApiVersion}" copy-unmatched-params="false" />', outbound: '' }
  { name: 'responses', urlTemplate: '/v1/responses', inbound: '<set-backend-service backend-id="responses" /><rewrite-uri template="/responses" copy-unmatched-params="false" /><set-body>@{ var body = context.Request.Body.As&lt;JObject&gt;(preserveContent: true); body[&quot;model&quot;] = &quot;${chatDeployment}&quot;; return body.ToString(); }</set-body>', outbound: '' }
]
resource apiOperations 'Microsoft.ApiManagement/service/apis/operations@2024-05-01' = [for operation in operations: {
  parent: api
  name: operation.name
  properties: { displayName: operation.name, method: 'POST', urlTemplate: operation.urlTemplate }
}]
resource operationPolicies 'Microsoft.ApiManagement/service/apis/operations/policies@2024-05-01' = [for (operation, i) in operations: {
  parent: apiOperations[i]
  name: 'policy'
  properties: { format: 'rawxml', value: '<policies><inbound><base />${operation.inbound}</inbound><backend><base /></backend><outbound><base />${operation.outbound}</outbound><on-error><base /></on-error></policies>' }
  dependsOn: [apiPolicy, externalCache, embedCache, responsesBackend]
}]

// Internal inventory REST API, exposed to agents as an MCP server (tools only).
resource inventoryApi 'Microsoft.ApiManagement/service/apis@2024-05-01' = {
  parent: apim
  name: 'inventory'
  properties: { displayName: 'Inventory', path: 'inventory-api', protocols: ['https'], subscriptionRequired: true, serviceUrl: 'https://${inventoryFqdn}/inventory' }
}
var inventoryOperations = [
  { name: 'list-items', method: 'GET', urlTemplate: '/items', description: 'List inventory items with available quantity.', parameters: [] }
  { name: 'get-item', method: 'GET', urlTemplate: '/items/{sku}', description: 'Get one inventory item by SKU.', parameters: [{ name: 'sku', type: 'string', required: true }] }
  { name: 'reserve-stock', method: 'POST', urlTemplate: '/reservations', description: 'Reserve a quantity of one SKU.', parameters: [] }
]
resource inventoryOps 'Microsoft.ApiManagement/service/apis/operations@2024-05-01' = [for operation in inventoryOperations: {
  parent: inventoryApi
  name: operation.name
  properties: { displayName: operation.name, description: operation.description, method: operation.method, urlTemplate: operation.urlTemplate, templateParameters: operation.parameters }
}]
resource inventoryPolicy 'Microsoft.ApiManagement/service/apis/policies@2024-05-01' = {
  parent: inventoryApi
  name: 'policy'
  properties: { format: 'rawxml', value: '<policies><inbound><base /><set-backend-service backend-id="inventory" /><authentication-managed-identity resource="https://cognitiveservices.azure.com" /></inbound><backend><base /></backend><outbound><base /><set-header name="x-correlation-id" exists-action="override"><value>@(context.RequestId.ToString())</value></set-header></outbound><on-error><base /></on-error></policies>' }
  dependsOn: [inventoryBackend]
}
resource mcpApi 'Microsoft.ApiManagement/service/apis@2025-03-01-preview' = {
  parent: apim
  name: 'inventory-mcp'
  properties: {
    displayName: 'Inventory MCP server'
    path: 'inventory-mcp'
    protocols: ['https']
    type: 'mcp'
    subscriptionRequired: true
    mcpTools: [
      { name: inventoryOperations[0].name, description: inventoryOperations[0].description, operationId: inventoryOps[0].id }
      { name: inventoryOperations[1].name, description: inventoryOperations[1].description, operationId: inventoryOps[1].id }
      { name: inventoryOperations[2].name, description: inventoryOperations[2].description, operationId: inventoryOps[2].id }
    ]
  }
}

// One product and subscription per team. A subscription key alone is not enough: the product also requires the
// team identity's Entra token (shared audience, team bound by object ID), and holds the token limits and model allowlist.
var productPolicyTemplate = '''<policies>
  <inbound>
    <base />
    <validate-jwt header-name="Authorization" failed-validation-httpcode="401" failed-validation-error-message="Unauthorized. Access token is missing or invalid." require-scheme="Bearer">
      <openid-config url="https://login.microsoftonline.com/{tenant}/v2.0/.well-known/openid-configuration" />
      <audiences><audience>{audience}</audience><audience>api://{audience}</audience></audiences>
      <issuers><issuer>https://login.microsoftonline.com/{tenant}/v2.0</issuer><issuer>https://sts.windows.net/{tenant}/</issuer></issuers>
      <required-claims><claim name="oid" match="any"><value>{principal}</value></claim></required-claims>
    </validate-jwt>
    <choose>
      <when condition="@(context.Api.Id == &quot;ai-gateway&quot;)">
        <choose>
          <when condition="@(!new [] { {models} }.Contains((string)context.Request.Body.As&lt;JObject&gt;(preserveContent: true)[&quot;model&quot;]))">
            <return-response><set-status code="403" reason="Forbidden" /><set-header name="content-type" exists-action="override"><value>application/json</value></set-header><set-body>{"error":{"code":"model_not_allowed","message":"This team is not allowed to call the requested model."}}</set-body></return-response>
          </when>
        </choose>
        <llm-token-limit counter-key="@(context.Subscription.Id)" tokens-per-minute="{tpm}" token-quota="{quota}" token-quota-period="Hourly" estimate-prompt-tokens="false" remaining-tokens-header-name="x-gw-remaining-tokens" remaining-quota-tokens-header-name="x-gw-remaining-quota" tokens-consumed-header-name="x-gw-tokens-consumed" retry-after-header-name="Retry-After" />
      </when>
    </choose>
  </inbound>
  <backend><base /></backend>
  <outbound><base /></outbound>
  <on-error><base /></on-error>
</policies>'''
resource products 'Microsoft.ApiManagement/service/products@2024-05-01' = [for team in teams: {
  parent: apim
  name: 'team-${team.name}'
  properties: { displayName: 'Team ${team.name}', subscriptionRequired: true, approvalRequired: false, subscriptionsLimit: 1, state: 'published' }
}]
resource productAiApis 'Microsoft.ApiManagement/service/products/apis@2024-05-01' = [for (team, i) in teams: {
  parent: products[i]
  name: api.name
}]
resource productInventoryApis 'Microsoft.ApiManagement/service/products/apis@2024-05-01' = [for (team, i) in teams: {
  parent: products[i]
  name: inventoryApi.name
}]
resource productMcpApis 'Microsoft.ApiManagement/service/products/apis@2024-05-01' = [for (team, i) in teams: {
  parent: products[i]
  name: mcpApi.name
}]
resource productPolicies 'Microsoft.ApiManagement/service/products/policies@2024-05-01' = [for (team, i) in teams: {
  parent: products[i]
  name: 'policy'
  properties: { format: 'rawxml', value: replace(replace(replace(replace(replace(replace(productPolicyTemplate, '{tenant}', entraTenantId), '{audience}', apiAudience), '{principal}', team.principalId),
    '{models}', replace(replace(replace(string(team.models), '[', ''), ']', ''), '"', '&quot;')), '{tpm}', string(team.tokensPerMinute)), '{quota}', string(team.hourlyTokenQuota)) }
}]
resource subscriptions 'Microsoft.ApiManagement/service/subscriptions@2024-05-01' = [for (team, i) in teams: {
  parent: apim
  name: 'team-${team.name}'
  properties: { displayName: 'Team ${team.name}', scope: products[i].id, state: 'active' }
}]

output gatewayUrl string = apim.properties.gatewayUrl
output apimPrincipalId string = apim.identity.principalId
output faultFqdn string = faultFqdn
output candidateFqdn string = candidateFqdn
output inventoryFqdn string = inventoryFqdn
output workspaceCustomerId string = workspace.properties.customerId
output insightsAppId string = insights.properties.AppId
output redisHost string = redis.properties.hostName
output modelEndpoint string = openai.properties.endpoint
output modelAccessAssignmentId string = modelAccess.id
output modelLocalAuthDisabled bool = openai.properties.disableLocalAuth
output privateNetworking bool = privateNetworking
