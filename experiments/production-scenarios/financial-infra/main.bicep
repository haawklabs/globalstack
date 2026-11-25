// Financial RAG scenario. One resource-group deployment, the same source for Azure and GlobalStack.
// Every data-plane hop uses the app's managed identity; local keys are disabled where the service allows it.
param location string = resourceGroup().location
param openaiAccountName string = ''
param runId string
@maxLength(12)
param serviceName string
param entraTenantId string
@description('Application ID of the API registration that callers request tokens for.')
param apiAudience string
@description('JSON map of caller object ID to { tenant, groups, admin }.')
param principalMap string
param registryName string
param imageReference string
param appRevisionSuffix string = 'r1'
param rateLimitCalls int = 20
param modelMaxTokens int = 200
param apimSku string = 'BasicV2'
param searchIndexName string = 'filings'
@description('WebSocket sessions close at token expiry or after this many seconds, whichever is first.')
param wsMaxSessionSeconds int = 120
@description('Per-call timeout for model requests, in milliseconds.')
param modelTimeoutMs int = 60000
@description('Phrases the input and output policy always blocks (Content Safety custom blocklist).')
param blocklistItems array = ['pump and dump', 'front-run the earnings']

var tags = { project: 'globalstack-production-scenarios', run: runId }
var roles = {
  blobContributor: 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
  searchIndexContributor: '8ebe5a00-799e-43f5-93ac-243d3dce84a7'
  searchServiceContributor: '7ca78c08-252a-4471-8644-bb5ff32d4ba0'
  cognitiveUser: 'a97b65f3-24c7-4388-baec-2e87135dc908'
  acrPull: '7f951dda-4ed3-4680-a7ca-43fe172d538d'
}

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: '${serviceName}-app'
  location: location
  tags: tags
}

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = {
  name: registryName
}
resource pull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: registry
  name: guid(registry.id, identity.id, roles.acrPull)
  properties: { principalId: identity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.acrPull) }
}

// Source filings: versioned, no shared keys.
resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: '${serviceName}files'
  location: location
  tags: tags
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: { allowSharedKeyAccess: false, allowBlobPublicAccess: false, minimumTlsVersion: 'TLS1_2', supportsHttpsTrafficOnly: true }
}
resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: { isVersioningEnabled: true }
}
resource filings 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'filings'
  properties: { publicAccess: 'None' }
}
resource filingsGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: filings
  name: guid(filings.id, identity.id, roles.blobContributor)
  properties: { principalId: identity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.blobContributor) }
}

resource search 'Microsoft.Search/searchServices@2025-05-01' = {
  name: '${serviceName}-search'
  location: location
  tags: tags
  sku: { name: 'basic' }
  properties: { replicaCount: 1, partitionCount: 1, hostingMode: 'Default', disableLocalAuth: true, publicNetworkAccess: 'Enabled', semanticSearch: 'free' }
}
resource searchGrants 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for role in [roles.searchIndexContributor, roles.searchServiceContributor]: {
  scope: search
  name: guid(search.id, identity.id, role)
  properties: { principalId: identity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', role) }
}]

// The OpenAI account and model deployments live in models.bicep, deployed once per run, so app
// configuration changes never rewrite them.
resource openai 'Microsoft.CognitiveServices/accounts@2024-10-01' existing = {
  name: empty(openaiAccountName) ? '${serviceName}-aoai' : openaiAccountName
}
resource embedding 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' existing = {
  parent: openai
  name: 'embed'
}
resource chat 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' existing = {
  parent: openai
  name: 'chat'
}
resource safety 'Microsoft.CognitiveServices/accounts@2024-10-01' = {
  name: '${serviceName}-safety'
  location: location
  tags: tags
  kind: 'ContentSafety'
  sku: { name: 'S0' }
  properties: { customSubDomainName: '${serviceName}-safety', disableLocalAuth: true, publicNetworkAccess: 'Enabled' }
}
resource openaiGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: openai
  name: guid(openai.id, identity.id, roles.cognitiveUser)
  properties: { principalId: identity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.cognitiveUser) }
}
resource safetyGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: safety
  name: guid(safety.id, identity.id, roles.cognitiveUser)
  properties: { principalId: identity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.cognitiveUser) }
}

// Audit store: one partition per corpus tenant, Entra-only data access.
resource cosmos 'Microsoft.DocumentDB/databaseAccounts@2024-11-15' = {
  name: '${serviceName}-audit'
  location: location
  tags: tags
  kind: 'GlobalDocumentDB'
  properties: {
    databaseAccountOfferType: 'Standard'
    locations: [{ locationName: location, failoverPriority: 0 }]
    capabilities: [{ name: 'EnableServerless' }]
    disableLocalAuth: true
    publicNetworkAccess: 'Enabled'
    consistencyPolicy: { defaultConsistencyLevel: 'Session' }
  }
}
resource auditDatabase 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases@2024-11-15' = {
  parent: cosmos
  name: 'audit'
  properties: { resource: { id: 'audit' } }
}
resource answers 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: auditDatabase
  name: 'answers'
  properties: { resource: { id: 'answers', partitionKey: { paths: ['/tenantId'], kind: 'Hash' } } }
}
resource auditGrant 'Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments@2024-11-15' = {
  parent: cosmos
  name: guid(answers.id, identity.id, 'data-contributor')
  properties: {
    principalId: identity.properties.principalId
    roleDefinitionId: '${cosmos.id}/sqlRoleDefinitions/00000000-0000-0000-0000-000000000002'
    scope: '${cosmos.id}/dbs/audit/colls/answers'
  }
}

// Console logs are read from the replica log stream; no workspace keys are involved.
resource environment 'Microsoft.App/managedEnvironments@2025-01-01' = {
  name: '${serviceName}-env'
  location: location
  tags: tags
  properties: {}
}
resource app 'Microsoft.App/containerApps@2025-01-01' = {
  name: '${serviceName}-api'
  location: location
  tags: tags
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${identity.id}': {} } }
  properties: {
    managedEnvironmentId: environment.id
    configuration: {
      activeRevisionsMode: 'Single'
      registries: [{ server: registry.properties.loginServer, identity: identity.id }]
      ingress: { external: true, targetPort: 8080, transport: 'http', allowInsecure: false }
    }
    template: {
      revisionSuffix: appRevisionSuffix
      containers: [{
        name: 'api'
        image: imageReference
        resources: { cpu: json('0.5'), memory: '1Gi' }
        env: [
          { name: 'PORT', value: '8080' }
          { name: 'AZURE_CLIENT_ID', value: identity.properties.clientId }
          { name: 'APP_REVISION', value: appRevisionSuffix }
          { name: 'ENTRA_TENANT_ID', value: entraTenantId }
          { name: 'API_AUDIENCE', value: apiAudience }
          { name: 'PRINCIPAL_MAP', value: principalMap }
          { name: 'OPENAI_ENDPOINT', value: openai.properties.endpoint }
          { name: 'OPENAI_EMBEDDING_DEPLOYMENT', value: embedding.name }
          { name: 'OPENAI_CHAT_DEPLOYMENT', value: chat.name }
          { name: 'MODEL_MAX_TOKENS', value: string(modelMaxTokens) }
          { name: 'MODEL_TIMEOUT_MS', value: string(modelTimeoutMs) }
          { name: 'CONTENT_SAFETY_ENDPOINT', value: safety.properties.endpoint }
          { name: 'CONTENT_SAFETY_BLOCKLIST', value: 'finance-abuse' }
          { name: 'CONTENT_SAFETY_BLOCKLIST_ITEMS', value: string(blocklistItems) }
          { name: 'SEARCH_ENDPOINT', value: 'https://${search.name}.search.windows.net/' }
          { name: 'SEARCH_INDEX', value: searchIndexName }
          { name: 'WS_MAX_SESSION_SECONDS', value: string(wsMaxSessionSeconds) }
          { name: 'SEARCH_CREATE_INDEX', value: 'true' }
          { name: 'BLOB_ENDPOINT', value: storage.properties.primaryEndpoints.blob }
          { name: 'BLOB_CONTAINER', value: filings.name }
          { name: 'COSMOS_ACCOUNT', value: cosmos.name }
          { name: 'COSMOS_ENDPOINT', value: cosmos.properties.documentEndpoint }
          { name: 'COSMOS_DATABASE', value: auditDatabase.name }
          { name: 'COSMOS_CONTAINER', value: answers.name }
        ]
        probes: [
          { type: 'Startup', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 3, timeoutSeconds: 2, failureThreshold: 60 }
          { type: 'Readiness', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 5, timeoutSeconds: 2, failureThreshold: 3 }
        ]
      }]
      scale: { minReplicas: 1, maxReplicas: 1 }
    }
  }
  dependsOn: [pull, filingsGrant, searchGrants, openaiGrant, safetyGrant, auditGrant]
}

// API Management: validates Entra tokens, throttles per caller, limits body size and forwards to the app.
resource apim 'Microsoft.ApiManagement/service@2024-05-01' = {
  name: '${serviceName}-apim'
  location: location
  tags: tags
  sku: { name: apimSku, capacity: 1 }
  properties: { publisherEmail: 'noreply@example.com', publisherName: 'GlobalStack scenario' }
}
var inboundPolicy = '''<policies>
  <inbound>
    <base />
    <validate-jwt header-name="Authorization" failed-validation-httpcode="401" failed-validation-error-message="Unauthorized. Access token is missing or invalid." require-scheme="Bearer">
      <openid-config url="https://login.microsoftonline.com/{tenant}/v2.0/.well-known/openid-configuration" />
      <audiences><audience>{audience}</audience><audience>api://{audience}</audience></audiences>
      <issuers><issuer>https://login.microsoftonline.com/{tenant}/v2.0</issuer></issuers>
    </validate-jwt>
    <rate-limit-by-key calls="{calls}" renewal-period="60" counter-key="@(context.Request.Headers.GetValueOrDefault(&quot;Authorization&quot;,&quot;anonymous&quot;))" />
    <validate-content unspecified-content-type-action="ignore" max-size="262144" size-exceeded-action="prevent" />
  </inbound>
  <backend><base /></backend>
  <outbound><base /></outbound>
  <on-error><base /></on-error>
</policies>'''
resource api 'Microsoft.ApiManagement/service/apis@2024-05-01' = {
  parent: apim
  name: 'financial'
  properties: { displayName: 'Financial research', path: 'fin', protocols: ['https'], serviceUrl: 'https://${app.properties.configuration.ingress.fqdn}', subscriptionRequired: false }
}
resource operations 'Microsoft.ApiManagement/service/apis/operations@2024-05-01' = [for operation in [
  { name: 'answer', method: 'POST', urlTemplate: '/api/answers' }
  { name: 'dashboard', method: 'GET', urlTemplate: '/api/dashboard' }
  { name: 'put-filing', method: 'PUT', urlTemplate: '/api/filings/{id}' }
  { name: 'delete-filing', method: 'DELETE', urlTemplate: '/api/filings/{id}' }
  { name: 'filing-chunks', method: 'GET', urlTemplate: '/api/filings/{id}/chunks' }
  { name: 'search-diagnostics', method: 'POST', urlTemplate: '/api/diagnostics/search' }
]: {
  parent: api
  name: operation.name
  properties: { displayName: operation.name, method: operation.method, urlTemplate: operation.urlTemplate, templateParameters: contains(operation.urlTemplate, '{id}') ? [{ name: 'id', type: 'string', required: true }] : [] }
}]
resource apiPolicy 'Microsoft.ApiManagement/service/apis/policies@2024-05-01' = {
  parent: api
  name: 'policy'
  properties: { format: 'rawxml', value: replace(replace(replace(inboundPolicy, '{tenant}', entraTenantId), '{audience}', apiAudience), '{calls}', string(rateLimitCalls)) }
}
resource streamApi 'Microsoft.ApiManagement/service/apis@2024-05-01' = {
  parent: apim
  name: 'financial-stream'
  properties: { displayName: 'Financial stream', path: 'fin-stream', type: 'websocket', protocols: ['wss'], serviceUrl: 'wss://${app.properties.configuration.ingress.fqdn}/api/stream', subscriptionRequired: false }
}

// Front Door with a WAF custom rule ahead of APIM. Benign traffic passes; the test signature is blocked.
resource waf 'Microsoft.Network/FrontDoorWebApplicationFirewallPolicies@2024-02-01' = {
  name: '${serviceName}waf'
  location: 'Global'
  tags: tags
  sku: { name: 'Standard_AzureFrontDoor' }
  properties: {
    policySettings: { enabledState: 'Enabled', mode: 'Prevention' }
    customRules: { rules: [{
      name: 'BlockScriptProbe'
      priority: 10
      ruleType: 'MatchRule'
      action: 'Block'
      matchConditions: [{ matchVariable: 'QueryString', operator: 'Contains', negateCondition: false, matchValue: ['<script'], transforms: ['Lowercase', 'UrlDecode'] }]
    }] }
  }
}
resource frontDoor 'Microsoft.Cdn/profiles@2024-02-01' = {
  name: '${serviceName}-fd'
  location: 'Global'
  tags: tags
  sku: { name: 'Standard_AzureFrontDoor' }
}
resource endpoint 'Microsoft.Cdn/profiles/afdEndpoints@2024-02-01' = {
  parent: frontDoor
  name: '${serviceName}-edge'
  location: 'Global'
  properties: { enabledState: 'Enabled' }
}
resource originGroup 'Microsoft.Cdn/profiles/originGroups@2024-02-01' = {
  parent: frontDoor
  name: 'apim'
  properties: { loadBalancingSettings: { sampleSize: 4, successfulSamplesRequired: 3, additionalLatencyInMilliseconds: 50 } }
}
resource origin 'Microsoft.Cdn/profiles/originGroups/origins@2024-02-01' = {
  parent: originGroup
  name: 'gateway'
  properties: { hostName: replace(apim.properties.gatewayUrl, 'https://', ''), originHostHeader: replace(apim.properties.gatewayUrl, 'https://', ''), httpsPort: 443, priority: 1, weight: 1000, enabledState: 'Enabled', enforceCertificateNameCheck: true }
}
resource route 'Microsoft.Cdn/profiles/afdEndpoints/routes@2024-02-01' = {
  parent: endpoint
  name: 'all'
  properties: { originGroup: { id: originGroup.id }, supportedProtocols: ['Https'], patternsToMatch: ['/*'], forwardingProtocol: 'HttpsOnly', linkToDefaultDomain: 'Enabled', httpsRedirect: 'Disabled', enabledState: 'Enabled' }
  dependsOn: [origin]
}
resource securityPolicy 'Microsoft.Cdn/profiles/securityPolicies@2024-02-01' = {
  parent: frontDoor
  name: 'waf'
  properties: { parameters: { type: 'WebApplicationFirewall', wafPolicy: { id: waf.id }, associations: [{ domains: [{ id: endpoint.id }], patternsToMatch: ['/*'] }] } }
}

output appFqdn string = app.properties.configuration.ingress.fqdn
output gatewayUrl string = apim.properties.gatewayUrl
output edgeHost string = endpoint.properties.hostName
output identityPrincipalId string = identity.properties.principalId
output searchEndpoint string = 'https://${search.name}.search.windows.net/'
output cosmosEndpoint string = cosmos.properties.documentEndpoint
