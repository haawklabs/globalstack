// Customer insights scenario. One resource-group deployment, the same source for Azure and GlobalStack.
// Every data-plane hop uses a user-assigned managed identity; local keys are disabled where the service allows it.
param location string = resourceGroup().location
param runId string
@maxLength(12)
param serviceName string
param entraTenantId string
@description('Application ID of the API registration that copilot callers request tokens for.')
param apiAudience string
@description('JSON map of caller object ID to { region: north | south | all, ops?: true }.')
param principalMap string
param registryName string
param processorImage string
param copilotImage string
param appRevisionSuffix string = 'r1'
@description('Existing shared model account and its group; runs never create or change it.')
param openaiAccountName string
param openaiResourceGroup string = resourceGroup().name
param chatDeployment string = 'chat'
param embeddingDeployment string = 'embed'
@description('Principal that uploads transcripts and reads dead letters (the run operator).')
param operatorPrincipalId string
@description('Object IDs of the foundation workload identities.')
param processorPrincipalId string
param copilotPrincipalId string
param dbAdminPrincipalId string
param operatorPrincipalType string = 'ServicePrincipal'
param languageSku string = 'S'
param tokenBudgetPerWindow int = 200000
param tokenBudgetWindowSeconds int = 600
param modelTimeoutMs int = 60000
param modelMaxTokens int = 200
param processorMaxConcurrent int = 2
param itemMaxAttempts int = 3
param copilotRowCap int = 200
param copilotStatementTimeoutMs int = 3000
param logRetentionDays int = 30
@description('Private endpoints and VNet integration. GlobalStack does not emulate them yet, so the default is public access.')
param privateNetworking bool = false

var tags = { project: 'globalstack-production-scenarios', run: runId }
var roles = {
  acrPull: '7f951dda-4ed3-4680-a7ca-43fe172d538d'
  blobOwner: 'b7e6dc6d-f1e8-4753-8033-0f276bb0955b'
  blobContributor: 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
  blobReader: '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1'
  queueContributor: '974c5e8b-45b9-4653-ba55-5f855dd0fb88'
  tableContributor: '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3'
  storageAccountContributor: '17d1049b-9a84-46fb-8f53-869881c3d3ab'
  cognitiveUser: 'a97b65f3-24c7-4388-baec-2e87135dc908'
  metricsPublisher: '3913510d-42f4-4e42-8a64-420c390055eb'
}
var publicAccess = privateNetworking ? 'Disabled' : 'Enabled'

resource processorIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = { name: '${serviceName}-processor' }
resource copilotIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = { name: '${serviceName}-copilot' }
resource adminIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = { name: '${serviceName}-dbadmin' }
resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = { name: registryName }
var workloads = [
  { id: processorIdentity.id, principalId: processorPrincipalId }
  { id: copilotIdentity.id, principalId: copilotPrincipalId }
  { id: adminIdentity.id, principalId: dbAdminPrincipalId }
]
resource pulls 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for workload in workloads: {
  scope: registry
  name: guid(registry.id, workload.id, roles.acrPull)
  properties: { principalId: workload.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.acrPull) }
}]

// Landing storage: transcripts, item and event dead letters. No shared keys.
// With private networking the firewall denies all public traffic and workloads use the private endpoint. Public network
// access stays Enabled because Disabled also blocks the trusted-service exception Event Grid needs to dead-letter.
resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: '${serviceName}data'
  location: location
  tags: tags
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: { allowSharedKeyAccess: false, allowBlobPublicAccess: false, minimumTlsVersion: 'TLS1_2', supportsHttpsTrafficOnly: true, publicNetworkAccess: 'Enabled', networkAcls: { defaultAction: privateNetworking ? 'Deny' : 'Allow', bypass: 'AzureServices' } }
}
resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
}
resource landing 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'landing'
  properties: { publicAccess: 'None' }
}
resource itemDeadLetters 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'item-deadletters'
  properties: { publicAccess: 'None' }
}
resource containers 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = [for name in ['event-deadletters', 'probe-results']: {
  parent: blobService
  name: name
  properties: { publicAccess: 'None' }
}]
// The landing read grant is the one the role-denial fault revokes.
resource landingRead 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: landing
  name: guid(landing.id, processorIdentity.id, roles.blobReader)
  properties: { principalId: processorIdentity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.blobReader), description: 'insights-processor-landing-read' }
}
resource deadLetterWrite 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: itemDeadLetters
  name: guid(itemDeadLetters.id, processorIdentity.id, roles.blobContributor)
  properties: { principalId: processorIdentity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.blobContributor) }
}
resource operatorAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: storage
  name: guid(storage.id, operatorPrincipalId, roles.blobContributor)
  properties: { principalId: operatorPrincipalId, principalType: operatorPrincipalType, roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.blobContributor) }
}

// Functions host storage, identity-based.
resource hostStorage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: '${serviceName}host'
  location: location
  tags: tags
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: { allowSharedKeyAccess: false, allowBlobPublicAccess: false, minimumTlsVersion: 'TLS1_2', supportsHttpsTrafficOnly: true }
}
resource hostGrants 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for role in [roles.blobOwner, roles.queueContributor, roles.tableContributor, roles.storageAccountContributor]: {
  scope: hostStorage
  name: guid(hostStorage.id, processorIdentity.id, role)
  properties: { principalId: processorIdentity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', role) }
}]

// Telemetry: workspace-based Application Insights with Entra-only ingestion.
resource workspace 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${serviceName}-logs'
  location: location
  tags: tags
  properties: { sku: { name: 'PerGB2018' }, retentionInDays: logRetentionDays, workspaceCapping: { dailyQuotaGb: 1 } }
}
resource insights 'Microsoft.Insights/components@2020-02-02' = {
  name: '${serviceName}-ai'
  location: location
  tags: tags
  kind: 'web'
  properties: { Application_Type: 'web', WorkspaceResourceId: workspace.id, DisableLocalAuth: true, RetentionInDays: logRetentionDays, IngestionMode: 'LogAnalytics' }
}
resource telemetryGrants 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for workload in take(workloads, 2): {
  scope: insights
  name: guid(insights.id, workload.id, roles.metricsPublisher)
  properties: { principalId: workload.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.metricsPublisher) }
}]

// PII detection: Entra-only Language account with a custom subdomain.
resource language 'Microsoft.CognitiveServices/accounts@2024-10-01' = {
  name: '${serviceName}-lang'
  location: location
  tags: tags
  kind: 'TextAnalytics'
  sku: { name: languageSku }
  properties: { customSubDomainName: '${serviceName}-lang', disableLocalAuth: true, publicNetworkAccess: publicAccess, networkAcls: { defaultAction: privateNetworking ? 'Deny' : 'Allow' } }
}
resource languageGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: language
  name: guid(language.id, processorIdentity.id, roles.cognitiveUser)
  properties: { principalId: processorIdentity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.cognitiveUser) }
}

module models 'openai-grant.bicep' = {
  name: 'insights-openai-${runId}'
  scope: resourceGroup(openaiResourceGroup)
  params: { openaiAccountName: openaiAccountName, principalIds: [processorPrincipalId, copilotPrincipalId] }
}

// PostgreSQL: Entra-only, pgvector allowlisted; the database administrator is the bootstrap identity.
resource postgres 'Microsoft.DBforPostgreSQL/flexibleServers@2024-08-01' = {
  name: '${serviceName}-db'
  location: location
  tags: tags
  sku: { name: 'Standard_B1ms', tier: 'Burstable' }
  properties: {
    version: '16'
    storage: { storageSizeGB: 32 }
    backup: { backupRetentionDays: 7, geoRedundantBackup: 'Disabled' }
    highAvailability: { mode: 'Disabled' }
    authConfig: { activeDirectoryAuth: 'Enabled', passwordAuth: 'Disabled', tenantId: entraTenantId }
    network: { publicNetworkAccess: publicAccess }
  }
}
resource postgresAdmin 'Microsoft.DBforPostgreSQL/flexibleServers/administrators@2024-08-01' = {
  parent: postgres
  name: dbAdminPrincipalId
  properties: { principalName: adminIdentity.name, principalType: 'ServicePrincipal', tenantId: entraTenantId }
}
resource extensions 'Microsoft.DBforPostgreSQL/flexibleServers/configurations@2024-08-01' = {
  parent: postgres
  name: 'azure.extensions'
  properties: { value: 'VECTOR', source: 'user-override' }
  dependsOn: [postgresAdmin]
}
resource database 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2024-08-01' = {
  parent: postgres
  name: 'insights'
  properties: { charset: 'UTF8', collation: 'en_US.utf8' }
  dependsOn: [extensions]
}
// Without private networking, workloads reach the server over Azure's public path (recorded deviation).
resource azureServices 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules@2024-08-01' = if (!privateNetworking) {
  parent: postgres
  name: 'AllowAllAzureServicesAndResourcesWithinAzureIps'
  properties: { startIpAddress: '0.0.0.0', endIpAddress: '0.0.0.0' }
  dependsOn: [database]
}

module network 'network.bicep' = if (privateNetworking) {
  name: 'insights-network-${runId}'
  params: { location: location, serviceName: serviceName, tags: tags, storageId: storage.id, postgresId: postgres.id, languageId: language.id }
}

var postgresHost = '${postgres.name}.postgres.database.azure.com'
var telemetrySettings = [
  { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: insights.properties.ConnectionString }
]

// Processor: Functions custom container on Elastic Premium, one instance, bounded concurrency.
resource plan 'Microsoft.Web/serverfarms@2024-11-01' = {
  name: '${serviceName}-plan'
  location: location
  tags: tags
  kind: 'elastic'
  sku: { name: 'EP1', tier: 'ElasticPremium', capacity: 1 }
  properties: { reserved: true, maximumElasticWorkerCount: 1 }
}
resource processor 'Microsoft.Web/sites@2024-11-01' = {
  name: '${serviceName}-processor'
  location: location
  tags: tags
  kind: 'functionapp,linux,container'
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${processorIdentity.id}': {} } }
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    virtualNetworkSubnetId: privateNetworking ? network!.outputs.functionsSubnetId : null
    siteConfig: {
      linuxFxVersion: 'DOCKER|${processorImage}'
      acrUseManagedIdentityCreds: true
      acrUserManagedIdentityID: processorIdentity.properties.clientId
      ftpsState: 'Disabled'
      minTlsVersion: '1.2'
      minimumElasticInstanceCount: 1
      functionAppScaleLimit: 1
      vnetRouteAllEnabled: privateNetworking
      appSettings: concat([
        { name: 'FUNCTIONS_EXTENSION_VERSION', value: '~4' }
        { name: 'FUNCTIONS_WORKER_RUNTIME', value: 'node' }
        { name: 'WEBSITES_ENABLE_APP_SERVICE_STORAGE', value: 'false' }
        { name: 'AZURE_CLIENT_ID', value: processorIdentity.properties.clientId }
        { name: 'AzureWebJobsStorage__accountName', value: hostStorage.name }
        { name: 'AzureWebJobsStorage__credential', value: 'managedidentity' }
        { name: 'AzureWebJobsStorage__clientId', value: processorIdentity.properties.clientId }
        { name: 'APPLICATIONINSIGHTS_AUTHENTICATION_STRING', value: 'ClientId=${processorIdentity.properties.clientId};Authorization=AAD' }
        { name: 'APP_REVISION', value: appRevisionSuffix }
        { name: 'STORAGE_ACCOUNT', value: storage.name }
        { name: 'BLOB_ENDPOINT', value: storage.properties.primaryEndpoints.blob }
        { name: 'LANDING_CONTAINER', value: 'landing' }
        { name: 'ITEM_DEADLETTER_CONTAINER', value: 'item-deadletters' }
        { name: 'LANGUAGE_ENDPOINT', value: language.properties.endpoint }
        { name: 'OPENAI_ENDPOINT', value: models.outputs.endpoint }
        { name: 'OPENAI_CHAT_DEPLOYMENT', value: chatDeployment }
        { name: 'OPENAI_EMBEDDING_DEPLOYMENT', value: embeddingDeployment }
        { name: 'DB_HOST', value: postgresHost }
        { name: 'DB_NAME', value: database.name }
        { name: 'DB_USER', value: processorIdentity.name }
        { name: 'TOKEN_BUDGET_PER_WINDOW', value: string(tokenBudgetPerWindow) }
        { name: 'TOKEN_BUDGET_WINDOW_SECONDS', value: string(tokenBudgetWindowSeconds) }
        { name: 'MODEL_TIMEOUT_MS', value: string(modelTimeoutMs) }
        { name: 'MODEL_MAX_TOKENS', value: string(modelMaxTokens) }
        { name: 'PROCESSOR_MAX_CONCURRENT', value: string(processorMaxConcurrent) }
        { name: 'ITEM_MAX_ATTEMPTS', value: string(itemMaxAttempts) }
      ], telemetrySettings)
    }
  }
  dependsOn: [pulls, hostGrants, landingRead, deadLetterWrite, languageGrant, telemetryGrants]
}

// Copilot and the database bootstrap job share one Container Apps environment.
resource environment 'Microsoft.App/managedEnvironments@2025-01-01' = {
  name: '${serviceName}-env'
  location: location
  tags: tags
  properties: privateNetworking ? {
    vnetConfiguration: { infrastructureSubnetId: network!.outputs.appsSubnetId, internal: false }
    workloadProfiles: [{ name: 'Consumption', workloadProfileType: 'Consumption' }]
  } : {}
}
resource copilot 'Microsoft.App/containerApps@2025-01-01' = {
  name: '${serviceName}-copilot'
  location: location
  tags: tags
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${copilotIdentity.id}': {} } }
  properties: {
    managedEnvironmentId: environment.id
    configuration: {
      activeRevisionsMode: 'Single'
      registries: [{ server: registry.properties.loginServer, identity: copilotIdentity.id }]
      ingress: { external: true, targetPort: 8080, transport: 'http', allowInsecure: false }
    }
    template: {
      revisionSuffix: appRevisionSuffix
      containers: [{
        name: 'copilot'
        image: copilotImage
        resources: { cpu: json('0.5'), memory: '1Gi' }
        env: concat([
          { name: 'PORT', value: '8080' }
          { name: 'AZURE_CLIENT_ID', value: copilotIdentity.properties.clientId }
          { name: 'APP_REVISION', value: appRevisionSuffix }
          { name: 'ENTRA_TENANT_ID', value: entraTenantId }
          { name: 'API_AUDIENCE', value: apiAudience }
          { name: 'PRINCIPAL_MAP', value: principalMap }
          { name: 'OPENAI_ENDPOINT', value: models.outputs.endpoint }
          { name: 'OPENAI_CHAT_DEPLOYMENT', value: chatDeployment }
          { name: 'OPENAI_EMBEDDING_DEPLOYMENT', value: embeddingDeployment }
          { name: 'MODEL_TIMEOUT_MS', value: string(modelTimeoutMs) }
          { name: 'DB_HOST', value: postgresHost }
          { name: 'DB_NAME', value: database.name }
          { name: 'DB_USER', value: copilotIdentity.name }
          { name: 'COPILOT_ROW_CAP', value: string(copilotRowCap) }
          { name: 'COPILOT_STATEMENT_TIMEOUT_MS', value: string(copilotStatementTimeoutMs) }
        ], telemetrySettings)
        probes: [
          { type: 'Startup', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 3, timeoutSeconds: 2, failureThreshold: 60 }
          { type: 'Readiness', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 5, timeoutSeconds: 2, failureThreshold: 3 }
        ]
      }]
      scale: { minReplicas: 1, maxReplicas: 1 }
    }
  }
  dependsOn: [pulls, telemetryGrants]
}
resource bootstrap 'Microsoft.App/jobs@2025-01-01' = {
  name: '${serviceName}-dbinit'
  location: location
  tags: tags
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${adminIdentity.id}': {} } }
  properties: {
    environmentId: environment.id
    configuration: {
      triggerType: 'Manual'
      replicaTimeout: 600
      replicaRetryLimit: 0
      manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 }
      registries: [{ server: registry.properties.loginServer, identity: adminIdentity.id }]
    }
    template: {
      containers: [{
        name: 'dbinit'
        image: copilotImage
        command: ['node', 'copilot/bootstrap.mjs']
        resources: { cpu: json('0.25'), memory: '0.5Gi' }
        env: [
          { name: 'AZURE_CLIENT_ID', value: adminIdentity.properties.clientId }
          { name: 'MODE', value: 'bootstrap' }
          { name: 'DB_HOST', value: postgresHost }
          { name: 'DB_NAME', value: database.name }
          { name: 'DB_USER', value: adminIdentity.name }
          { name: 'WRITER_ROLE', value: processorIdentity.name }
          { name: 'WRITER_OBJECT_ID', value: processorIdentity.properties.principalId }
          { name: 'READER_ROLE', value: copilotIdentity.name }
          { name: 'READER_OBJECT_ID', value: copilotIdentity.properties.principalId }
        ]
      }]
    }
  }
  dependsOn: [pulls, azureServices]
}

output copilotFqdn string = copilot.properties.configuration.ingress.fqdn
output processorHost string = processor.properties.defaultHostName
output storageAccount string = storage.name
output blobEndpoint string = storage.properties.primaryEndpoints.blob
output languageEndpoint string = language.properties.endpoint
output postgresHost string = postgresHost
output appInsightsAppId string = insights.properties.AppId
output processorName string = processor.name
output bootstrapJob string = bootstrap.name
output privateNetworking bool = privateNetworking
