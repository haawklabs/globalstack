// Support operations agent (scenario 3). One resource-group deployment, the same source for Azure and GlobalStack.
// Every hop uses the caller's own user-assigned managed identity; local (key) auth is disabled where supported.
param location string = resourceGroup().location
param runId string
@maxLength(10)
param serviceName string
@description('Existing shared OpenAI account; never created or changed by this template.')
param openaiAccountName string
param chatDeployment string = 'chat'
param embeddingDeployment string = 'embed'
param entraTenantId string
@description('Application ID of the API registration the workloads request tokens for (Orders, agent, operator API).')
param apiAudience string
@description('Audience the MCP server (Easy Auth) accepts.')
param mcpAudience string = apiAudience
@description('Fault injection: when set, the MCP server trusts this app registration (client ID) instead, so tokens for mcpAudience are rejected.')
param mcpAuthClientIdOverride string = ''
@description('Approval app registration (client ID) with a federated credential for the approval identity. Empty disables on-behalf-of.')
param approvalAppClientId string = ''
@description('Resource ID of a long-lived user-assigned identity for the approval app (the subject of its federated credential). Empty uses the per-run identity.')
param approvalIdentityResourceId string = ''
@description('JSON map of approver object ID to { role: "approver" }.')
param approverMap string = '{}'
@description('Object ID of the operator (test runner) principal.')
param operatorPrincipalId string
param registryName string
param agentImage string
param functionsImage string
param appRevisionSuffix string = 'r1'
param functionsRevision string = 'r1'
@description('Private endpoints and DNS for SQL, Cosmos, Key Vault and Service Bus. Not emulated by GlobalStack yet (issue #160).')
param privateNetworking bool = false
param refundApprovalThresholdCents int = 10000
param approvalWindowSeconds int = 120
param maxSteps int = 6
param maxModelRequests int = 8
param maxTokensPerTicket int = 6000
param modelTimeoutMs int = 60000
param modelRetryAttempts int = 3
param memoryTtlSeconds int = 86400
param partnerKeyCacheSeconds int = 60
@secure()
param partnerApiKey string
@minValue(1)
@maxValue(10)
param ticketMaxDeliveryCount int = 3
param acceptedTicketSchemas string = '1'
@description('Fault injection: replaces the Orders URL used by the orchestrator and MCP server when set.')
param ordersUrlOverride string = ''
@allowed(['Consumption', 'Dedicated'])
param schedulerSku string = 'Consumption'
@allowed(['Standard', 'Premium'])
param serviceBusSku string = 'Standard'
param sqlSkuName string = 'GP_S_Gen5_1'
param logRetentionDays int = 30

var tags = { project: 'globalstack-production-scenarios', run: runId }
var roles = {
  acrPull: '7f951dda-4ed3-4680-a7ca-43fe172d538d'
  cognitiveUser: 'a97b65f3-24c7-4388-baec-2e87135dc908'
  metricsPublisher: '3913510d-42f4-4e42-8a64-420c390055eb'
  logReader: '73c42c96-874c-492b-b04d-ab87d138a893'
  secretsUser: '4633458b-17de-408a-b874-0445c86b69e6' // gitleaks:allow Public Azure built-in role ID.
  busSender: '69a216fc-b8fb-44d8-bc22-1f3c2cd27a39'
  busReceiver: '4f6d3b9b-027b-4f4c-9142-0e5a2a2247e0'
  durableContributor: '0ad04412-c4d5-4796-b79c-f76d14c8d402'
  blobOwner: 'b7e6dc6d-f1e8-4753-8033-0f276bb0955b'
  queueContributor: '974c5e8b-45b9-4653-ba55-5f855dd0fb88'
  tableContributor: '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3'
}
var workloads = ['agent', 'orders', 'approval', 'ops', 'mcp', 'orchestrator']

resource agentId 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = { name: '${serviceName}-agent' }
resource ordersId 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = { name: '${serviceName}-orders' }
resource opsId 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = { name: '${serviceName}-ops' }
resource mcpId 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = { name: '${serviceName}-mcp' }
resource orchestratorId 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = { name: '${serviceName}-orchestrator' }
resource allIds 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = [for name in workloads: { name: '${serviceName}-${name}' }]

var approvalIdentityId = empty(approvalIdentityResourceId) ? allIds[2].id : approvalIdentityResourceId
resource approvalIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  scope: resourceGroup(split(approvalIdentityId, '/')[2], split(approvalIdentityId, '/')[4])
  name: last(split(approvalIdentityId, '/'))
}
resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = { name: registryName }
resource approvalPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(approvalIdentityResourceId)) {
  scope: registry
  name: guid(registry.id, approvalIdentityId, roles.acrPull)
  properties: { principalId: approvalIdentity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.acrPull) }
}
resource pulls 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for (name, i) in workloads: {
  scope: registry
  name: guid(registry.id, allIds[i].id, roles.acrPull)
  properties: { principalId: allIds[i].properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.acrPull) }
}]

// Telemetry: workspace-based Application Insights with Entra-only ingestion.
resource workspace 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${serviceName}-logs'
  location: location
  tags: tags
  properties: { sku: { name: 'PerGB2018' }, retentionInDays: logRetentionDays, workspaceCapping: { dailyQuotaGb: 1 } }
}
resource insights 'Microsoft.Insights/components@2020-02-02' = {
  name: '${serviceName}-insights'
  location: location
  tags: tags
  kind: 'web'
  properties: { Application_Type: 'web', WorkspaceResourceId: workspace.id, DisableLocalAuth: true, IngestionMode: 'LogAnalytics' }
}
resource publishers 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for (name, i) in workloads: {
  scope: insights
  name: guid(insights.id, allIds[i].id, roles.metricsPublisher)
  properties: { principalId: allIds[i].properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.metricsPublisher) }
}]
resource opsLogReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: workspace
  name: guid(workspace.id, opsId.id, roles.logReader)
  properties: { principalId: opsId.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.logReader) }
}

// Models: the shared account and its deployments are referenced, never written.
resource openai 'Microsoft.CognitiveServices/accounts@2024-10-01' existing = { name: openaiAccountName }
resource chat 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' existing = { parent: openai, name: chatDeployment }
resource embed 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' existing = { parent: openai, name: embeddingDeployment }
resource openaiGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: openai
  name: guid(openai.id, agentId.id, roles.cognitiveUser)
  properties: { principalId: agentId.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.cognitiveUser) }
}
resource safety 'Microsoft.CognitiveServices/accounts@2024-10-01' = {
  name: '${serviceName}-safety'
  location: location
  tags: tags
  kind: 'ContentSafety'
  sku: { name: 'S0' }
  properties: { customSubDomainName: '${serviceName}-safety', disableLocalAuth: true, publicNetworkAccess: 'Enabled' }
}
resource safetyGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: safety
  name: guid(safety.id, agentId.id, roles.cognitiveUser)
  properties: { principalId: agentId.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.cognitiveUser) }
}

// Cosmos DB: agent memory (vector policy, full-text index, TTL, partitioned by customer) and audit (unique logical IDs).
resource cosmos 'Microsoft.DocumentDB/databaseAccounts@2025-05-01-preview' = {
  name: '${serviceName}-cosmos'
  location: location
  tags: tags
  kind: 'GlobalDocumentDB'
  properties: {
    databaseAccountOfferType: 'Standard'
    locations: [{ locationName: location, failoverPriority: 0 }]
    capabilities: [{ name: 'EnableServerless' }, { name: 'EnableNoSQLVectorSearch' }, { name: 'EnableNoSQLFullTextSearch' }]
    disableLocalAuth: true
    publicNetworkAccess: privateNetworking ? 'Disabled' : 'Enabled'
    consistencyPolicy: { defaultConsistencyLevel: 'Session' }
  }
}
resource agentDatabase 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases@2025-05-01-preview' = {
  parent: cosmos
  name: 'agent'
  properties: { resource: { id: 'agent' } }
}
resource memory 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2025-05-01-preview' = {
  parent: agentDatabase
  name: 'memory'
  properties: { resource: {
    id: 'memory'
    partitionKey: { paths: ['/customerId'], kind: 'Hash' }
    defaultTtl: memoryTtlSeconds
    vectorEmbeddingPolicy: { vectorEmbeddings: [{ path: '/embedding', dataType: 'float32', distanceFunction: 'cosine', dimensions: 768 }] }
    fullTextPolicy: { defaultLanguage: 'en-US', fullTextPaths: [{ path: '/text', language: 'en-US' }] }
    indexingPolicy: {
      indexingMode: 'consistent'
      includedPaths: [{ path: '/*' }]
      excludedPaths: [{ path: '/embedding/*' }, { path: '/"_etag"/?' }]
      vectorIndexes: [{ path: '/embedding', type: 'quantizedFlat' }]
      fullTextIndexes: [{ path: '/text' }]
    }
  } }
}
resource audit 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2025-05-01-preview' = {
  parent: agentDatabase
  name: 'audit'
  properties: { resource: { id: 'audit', partitionKey: { paths: ['/correlationId'], kind: 'Hash' }, uniqueKeyPolicy: { uniqueKeys: [{ paths: ['/logicalId'] }] } } }
}
var cosmosGrants = [
  { who: 0, container: 'memory', role: '00000000-0000-0000-0000-000000000002' }
  { who: 0, container: 'audit', role: '00000000-0000-0000-0000-000000000002' }
  { who: 1, container: 'audit', role: '00000000-0000-0000-0000-000000000002' }
  { who: 5, container: 'audit', role: '00000000-0000-0000-0000-000000000002' }
  { who: 3, container: 'audit', role: '00000000-0000-0000-0000-000000000001' }
]
resource cosmosAssignments 'Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments@2025-05-01-preview' = [for grant in cosmosGrants: {
  parent: cosmos
  name: guid(cosmos.id, allIds[grant.who].id, grant.container, grant.role)
  properties: { principalId: allIds[grant.who].properties.principalId, roleDefinitionId: '${cosmos.id}/sqlRoleDefinitions/${grant.role}', scope: '${cosmos.id}/dbs/agent/colls/${grant.container}' }
  dependsOn: [memory, audit]
}]

// Key Vault: the Orders partner key, read by the Orders identity only.
resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: '${serviceName}-kv'
  location: location
  tags: tags
  properties: {
    tenantId: entraTenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
    publicNetworkAccess: privateNetworking ? 'Disabled' : 'Enabled'
  }
}
resource partnerKey 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: vault
  name: 'partner-api-key'
  properties: { value: partnerApiKey, attributes: { enabled: true } }
}
resource partnerKeyReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: partnerKey
  name: guid(partnerKey.id, ordersId.id, roles.secretsUser)
  properties: { principalId: ordersId.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.secretsUser) }
}

// Service Bus: session-enabled ticket queue keyed by customer, bounded delivery, dead-lettering; approval decisions.
var busSku = privateNetworking ? 'Premium' : serviceBusSku
resource bus 'Microsoft.ServiceBus/namespaces@2024-01-01' = {
  name: '${serviceName}-bus'
  location: location
  tags: tags
  sku: { name: busSku, tier: busSku, capacity: busSku == 'Premium' ? 1 : 0 }
  properties: { disableLocalAuth: true, minimumTlsVersion: '1.2', publicNetworkAccess: privateNetworking ? 'Disabled' : 'Enabled' }
}
resource tickets 'Microsoft.ServiceBus/namespaces/queues@2024-01-01' = {
  parent: bus
  name: 'tickets'
  properties: { requiresSession: true, maxDeliveryCount: ticketMaxDeliveryCount, lockDuration: 'PT1M', deadLetteringOnMessageExpiration: true, defaultMessageTimeToLive: 'P1D' }
}
resource approvals 'Microsoft.ServiceBus/namespaces/queues@2024-01-01' = {
  parent: bus
  name: 'approvals'
  properties: { requiresSession: true, maxDeliveryCount: 5, lockDuration: 'PT1M', deadLetteringOnMessageExpiration: true, defaultMessageTimeToLive: 'P1D' }
}
var ticketGrants = [
  { who: 3, role: roles.busSender }
  { who: 3, role: roles.busReceiver }
  { who: 5, role: roles.busReceiver }
]
resource ticketAssignments 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for grant in ticketGrants: {
  scope: tickets
  name: guid(tickets.id, allIds[grant.who].id, grant.role)
  properties: { principalId: allIds[grant.who].properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', grant.role) }
}]
var approvalGrants = [
  { who: 1, role: roles.busSender }
  { who: 5, role: roles.busReceiver }
]
resource approvalAssignments 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for grant in approvalGrants: {
  scope: approvals
  name: guid(approvals.id, allIds[grant.who].id, grant.role)
  properties: { principalId: allIds[grant.who].properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', grant.role) }
}]

// Azure SQL Database: serverless, Entra-only. The ops identity is the Entra admin and creates one database user
// per workload by SID. The refunds table has a unique constraint on the idempotency key.
resource sqlServer 'Microsoft.Sql/servers@2023-08-01' = {
  name: '${serviceName}-sql'
  location: location
  tags: tags
  properties: {
    minimalTlsVersion: '1.2'
    publicNetworkAccess: privateNetworking ? 'Disabled' : 'Enabled'
    administrators: { administratorType: 'ActiveDirectory', azureADOnlyAuthentication: true, login: opsId.name, sid: opsId.properties.clientId, principalType: 'Application', tenantId: entraTenantId }
  }
}
resource sqlAzureServices 'Microsoft.Sql/servers/firewallRules@2023-08-01' = if (!privateNetworking) {
  parent: sqlServer
  name: 'AllowAllWindowsAzureIps'
  properties: { startIpAddress: '0.0.0.0', endIpAddress: '0.0.0.0' }
}
resource sqlDatabase 'Microsoft.Sql/servers/databases@2023-08-01' = {
  parent: sqlServer
  name: 'support'
  location: location
  tags: tags
  sku: { name: sqlSkuName, tier: 'GeneralPurpose' }
  properties: { autoPauseDelay: 60, minCapacity: json('0.5'), maxSizeBytes: 2147483648, zoneRedundant: false, requestedBackupStorageRedundancy: 'Local' }
}

// Durable Task Scheduler backend for the orchestrator.
resource scheduler 'Microsoft.DurableTask/schedulers@2025-11-01' = {
  name: '${serviceName}-dts'
  location: location
  tags: tags
  properties: { ipAllowlist: ['0.0.0.0/0'], sku: { name: schedulerSku, capacity: schedulerSku == 'Dedicated' ? 1 : null } }
}
resource taskHub 'Microsoft.DurableTask/schedulers/taskHubs@2025-11-01' = {
  parent: scheduler
  name: 'support'
  properties: {}
}
resource schedulerGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: scheduler
  name: guid(scheduler.id, orchestratorId.id, roles.durableContributor)
  properties: { principalId: orchestratorId.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.durableContributor) }
}

module network 'network.bicep' = if (privateNetworking) {
  name: 'support-network-${runId}'
  params: { location: location, serviceName: serviceName, tags: tags, sqlServerId: sqlServer.id, cosmosAccountId: cosmos.id, keyVaultId: vault.id, serviceBusId: bus.id }
}

// Functions host storage (no shared keys) and one Elastic Premium plan for the orchestrator and MCP apps.
resource hostStorage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: '${serviceName}host'
  location: location
  tags: tags
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: { allowSharedKeyAccess: false, allowBlobPublicAccess: false, minimumTlsVersion: 'TLS1_2', supportsHttpsTrafficOnly: true }
}
var hostGrants = [
  { who: 5, role: roles.blobOwner }
  { who: 5, role: roles.queueContributor }
  { who: 5, role: roles.tableContributor }
  { who: 4, role: roles.blobOwner }
  { who: 4, role: roles.queueContributor }
  { who: 4, role: roles.tableContributor }
]
resource hostAssignments 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for grant in hostGrants: {
  scope: hostStorage
  name: guid(hostStorage.id, allIds[grant.who].id, grant.role)
  properties: { principalId: allIds[grant.who].properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', grant.role) }
}]
resource plan 'Microsoft.Web/serverfarms@2024-11-01' = {
  name: '${serviceName}-plan'
  location: location
  tags: tags
  kind: 'elastic'
  sku: { name: 'EP1', tier: 'ElasticPremium', capacity: 1 }
  properties: { reserved: true, maximumElasticWorkerCount: 1 }
}

// Container Apps: agent, Orders service, approval app and operator API, one identity each.
resource environment 'Microsoft.App/managedEnvironments@2025-01-01' = {
  name: '${serviceName}-env'
  location: location
  tags: tags
  // A delegated infrastructure subnet requires a workload-profile environment.
  properties: privateNetworking ? { vnetConfiguration: { infrastructureSubnetId: network!.outputs.appsSubnetId, internal: false }, workloadProfiles: [{ name: 'Consumption', workloadProfileType: 'Consumption' }] } : {}
}
var ordersUrl = empty(ordersUrlOverride) ? 'https://${serviceName}-orders.${environment.properties.defaultDomain}' : ordersUrlOverride
var cosmosEnv = [
  { name: 'COSMOS_ENDPOINT', value: cosmos.properties.documentEndpoint }
  { name: 'COSMOS_DATABASE', value: agentDatabase.name }
  { name: 'AUDIT_CONTAINER', value: audit.name }
]
var common = [
  { name: 'PORT', value: '8080' }
  { name: 'APP_REVISION', value: appRevisionSuffix }
  { name: 'ENTRA_TENANT_ID', value: entraTenantId }
  { name: 'API_AUDIENCE', value: apiAudience }
  { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: insights.properties.ConnectionString }
]
var operator = { '${toLower(operatorPrincipalId)}': { role: 'operator' } }
var mcpUrl = 'https://${serviceName}-mcp.azurewebsites.net/runtime/webhooks/mcp'
var databaseUsers = [
  { name: ordersId.name, objectId: ordersId.properties.principalId, roles: ['db_datareader', 'db_datawriter'] }
  { name: mcpId.name, objectId: mcpId.properties.principalId, roles: ['db_datareader'] }
  { name: orchestratorId.name, objectId: orchestratorId.properties.principalId, roles: ['db_datareader', 'db_datawriter'] }
]
var sqlEnv = [
  { name: 'SQL_SERVER', value: sqlServer.properties.fullyQualifiedDomainName }
  { name: 'SQL_DATABASE', value: sqlDatabase.name }
]
var appEnv = {
  agent: concat(common, cosmosEnv, [
    { name: 'ROLE', value: 'agent' }
    { name: 'CALLER_MAP', value: string(union(operator, { '${orchestratorId.properties.principalId}': { role: 'workflow' } })) }
    { name: 'OPENAI_ENDPOINT', value: openai.properties.endpoint }
    { name: 'OPENAI_CHAT_DEPLOYMENT', value: chat.name }
    { name: 'OPENAI_EMBEDDING_DEPLOYMENT', value: embed.name }
    { name: 'CONTENT_SAFETY_ENDPOINT', value: safety.properties.endpoint }
    { name: 'MCP_URL', value: mcpUrl }
    { name: 'MCP_AUDIENCE', value: mcpAudience }
    { name: 'MEMORY_CONTAINER', value: memory.name }
    { name: 'MAX_STEPS', value: string(maxSteps) }
    { name: 'MAX_MODEL_REQUESTS', value: string(maxModelRequests) }
    { name: 'MAX_TOKENS', value: string(maxTokensPerTicket) }
    { name: 'MODEL_TIMEOUT_MS', value: string(modelTimeoutMs) }
    { name: 'MODEL_RETRY_ATTEMPTS', value: string(modelRetryAttempts) }
    { name: 'RESPONSES_STORE', value: 'true' }
  ])
  orders: concat(common, cosmosEnv, sqlEnv, [
    { name: 'ROLE', value: 'orders' }
    { name: 'CALLER_MAP', value: string(union(operator, { '${mcpId.properties.principalId}': { role: 'tool' }, '${orchestratorId.properties.principalId}': { role: 'workflow' } })) }
    { name: 'APPROVER_MAP', value: approverMap }
    { name: 'APPROVAL_APP_CLIENT_ID', value: approvalAppClientId }
    { name: 'APPROVAL_THRESHOLD_CENTS', value: string(refundApprovalThresholdCents) }
    { name: 'KEY_VAULT_URI', value: vault.properties.vaultUri }
    { name: 'PARTNER_KEY_SECRET', value: partnerKey.name }
    { name: 'PARTNER_KEY_CACHE_SECONDS', value: string(partnerKeyCacheSeconds) }
    { name: 'SERVICE_BUS_NAMESPACE', value: '${bus.name}.servicebus.windows.net' }
    { name: 'APPROVALS_QUEUE', value: approvals.name }
  ])
  approval: concat(common, [
    { name: 'ROLE', value: 'approval' }
    { name: 'APPROVAL_APP_CLIENT_ID', value: approvalAppClientId }
    { name: 'ORDERS_URL', value: ordersUrl }
    { name: 'ORDERS_AUDIENCE', value: apiAudience }
  ])
  ops: concat(common, cosmosEnv, sqlEnv, [
    { name: 'ROLE', value: 'ops' }
    { name: 'CALLER_MAP', value: string(operator) }
    { name: 'DB_USERS', value: string(databaseUsers) }
    { name: 'TOOL_DATABASE_USER', value: mcpId.name }
    { name: 'SERVICE_BUS_NAMESPACE', value: '${bus.name}.servicebus.windows.net' }
    { name: 'TICKETS_QUEUE', value: tickets.name }
    { name: 'LOG_ANALYTICS_WORKSPACE_ID', value: workspace.properties.customerId }
    { name: 'LOG_ANALYTICS_ENDPOINT', value: 'https://api.loganalytics.io/' }
  ])
}
resource containerApps 'Microsoft.App/containerApps@2025-01-01' = [for (name, i) in ['agent', 'orders', 'approval', 'ops']: {
  name: '${serviceName}-${name}'
  location: location
  tags: tags
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${name == 'approval' ? approvalIdentityId : allIds[i].id}': {} } }
  properties: {
    managedEnvironmentId: environment.id
    configuration: {
      activeRevisionsMode: 'Single'
      registries: [{ server: registry.properties.loginServer, identity: name == 'approval' ? approvalIdentityId : allIds[i].id }]
      ingress: { external: true, targetPort: 8080, transport: 'http', allowInsecure: false }
    }
    template: {
      revisionSuffix: appRevisionSuffix
      containers: [{
        name: name
        image: agentImage
        resources: { cpu: json('0.5'), memory: '1Gi' }
        env: concat(appEnv[name], [{ name: 'AZURE_CLIENT_ID', value: name == 'approval' ? approvalIdentity.properties.clientId : allIds[i].properties.clientId }])
        probes: [
          { type: 'Startup', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 3, timeoutSeconds: 2, failureThreshold: 60 }
          { type: 'Readiness', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 5, timeoutSeconds: 2, failureThreshold: 3 }
        ]
      }]
      scale: { minReplicas: 1, maxReplicas: 1 }
    }
  }
  dependsOn: [pulls, approvalPull, publishers, openaiGrant, safetyGrant, cosmosAssignments, partnerKeyReader, ticketAssignments, approvalAssignments, opsLogReader, sqlAzureServices]
}]

// Functions: the orchestrator (Durable Task Scheduler) and the MCP server (Easy Auth), one identity each.
var functionSettings = {
  orchestrator: [
    { name: 'TICKETS__fullyQualifiedNamespace', value: '${bus.name}.servicebus.windows.net' }
    { name: 'TICKETS__credential', value: 'managedidentity' }
    { name: 'TICKETS__clientId', value: orchestratorId.properties.clientId }
    { name: 'APPROVALS__fullyQualifiedNamespace', value: '${bus.name}.servicebus.windows.net' }
    { name: 'APPROVALS__credential', value: 'managedidentity' }
    { name: 'APPROVALS__clientId', value: orchestratorId.properties.clientId }
    { name: 'TICKETS_QUEUE', value: tickets.name }
    { name: 'APPROVALS_QUEUE', value: approvals.name }
    { name: 'DURABLE_TASK_SCHEDULER_CONNECTION_STRING', value: 'Endpoint=${scheduler.properties.endpoint};Authentication=ManagedIdentity;ClientID=${orchestratorId.properties.clientId}' }
    { name: 'TASKHUB_NAME', value: taskHub.name }
    { name: 'AGENT_URL', value: 'https://${containerApps[0].properties.configuration.ingress.fqdn}' }
    { name: 'ACCEPTED_TICKET_SCHEMAS', value: acceptedTicketSchemas }
    { name: 'APPROVAL_WINDOW_SECONDS', value: string(approvalWindowSeconds) }
  ]
  mcp: []
}
var functionIdentity = { orchestrator: 5, mcp: 4 }
resource functions 'Microsoft.Web/sites@2024-11-01' = [for name in ['orchestrator', 'mcp']: {
  name: '${serviceName}-${name}'
  location: location
  tags: tags
  kind: 'functionapp,linux,container'
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${allIds[functionIdentity[name]].id}': {} } }
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    virtualNetworkSubnetId: privateNetworking ? network!.outputs.functionsSubnetId : null
    siteConfig: {
      linuxFxVersion: 'DOCKER|${functionsImage}'
      acrUseManagedIdentityCreds: true
      acrUserManagedIdentityID: allIds[functionIdentity[name]].properties.clientId
      ftpsState: 'Disabled'
      vnetRouteAllEnabled: privateNetworking
      minTlsVersion: '1.2'
      minimumElasticInstanceCount: 1
      functionAppScaleLimit: 1
      appSettings: concat([
        { name: 'FUNCTIONS_EXTENSION_VERSION', value: '~4' }
        { name: 'FUNCTIONS_WORKER_RUNTIME', value: 'node' }
        { name: 'AzureWebJobsScriptRoot', value: '/home/site/app/functions/${name}' }
        { name: 'AZURE_CLIENT_ID', value: allIds[functionIdentity[name]].properties.clientId }
        { name: 'AzureWebJobsStorage__accountName', value: hostStorage.name }
        { name: 'AzureWebJobsStorage__credential', value: 'managedidentity' }
        { name: 'AzureWebJobsStorage__clientId', value: allIds[functionIdentity[name]].properties.clientId }
        { name: 'WEBSITES_ENABLE_APP_SERVICE_STORAGE', value: 'false' }
        { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: insights.properties.ConnectionString }
        { name: 'APPLICATIONINSIGHTS_AUTHENTICATION_STRING', value: 'ClientId=${allIds[functionIdentity[name]].properties.clientId};Authorization=AAD' }
        { name: 'APP_REVISION', value: functionsRevision }
        { name: 'API_AUDIENCE', value: apiAudience }
        { name: 'ORDERS_URL', value: empty(ordersUrlOverride) ? 'https://${containerApps[1].properties.configuration.ingress.fqdn}' : ordersUrlOverride }
        { name: 'SQL_SERVER', value: sqlServer.properties.fullyQualifiedDomainName }
        { name: 'SQL_DATABASE', value: sqlDatabase.name }
        { name: 'COSMOS_ENDPOINT', value: cosmos.properties.documentEndpoint }
        { name: 'COSMOS_DATABASE', value: agentDatabase.name }
        { name: 'AUDIT_CONTAINER', value: audit.name }
      ], functionSettings[name])
    }
  }
  dependsOn: [pulls, publishers, hostAssignments, schedulerGrant, cosmosAssignments, ticketAssignments, approvalAssignments, sqlAzureServices]
}]
// Easy Auth on the MCP server: Entra tokens for the registered audience, from the agent identity only.
// App Service always accepts the registration's client ID as an audience, so the fault swaps the registration itself.
var mcpAuthClientId = empty(mcpAuthClientIdOverride) ? mcpAudience : mcpAuthClientIdOverride
resource mcpAuth 'Microsoft.Web/sites/config@2024-11-01' = {
  name: '${serviceName}-mcp/authsettingsV2'
  properties: {
    platform: { enabled: true }
    globalValidation: { requireAuthentication: true, unauthenticatedClientAction: 'Return401', excludedPaths: ['/api/health'] }
    identityProviders: { azureActiveDirectory: {
      enabled: true
      registration: { openIdIssuer: '${az.environment().authentication.loginEndpoint}${entraTenantId}/v2.0', clientId: mcpAuthClientId }
      validation: {
        allowedAudiences: [mcpAuthClientId, 'api://${mcpAuthClientId}']
        defaultAuthorizationPolicy: { allowedPrincipals: { identities: [agentId.properties.principalId] } }
      }
    } }
    login: { tokenStore: { enabled: false } }
  }
  dependsOn: [functions]
}

output agentFqdn string = containerApps[0].properties.configuration.ingress.fqdn
output ordersFqdn string = containerApps[1].properties.configuration.ingress.fqdn
output approvalFqdn string = containerApps[2].properties.configuration.ingress.fqdn
output opsFqdn string = containerApps[3].properties.configuration.ingress.fqdn
output orchestratorHost string = functions[0].properties.defaultHostName
output mcpHost string = functions[1].properties.defaultHostName
output mcpUrl string = mcpUrl
output privateNetworking bool = privateNetworking
output memoryTtlSeconds int = memoryTtlSeconds
output workspaceId string = workspace.properties.customerId
