// Azure-only test harness: a manual Container Apps job that runs the caller probe under the
// alpha-analyst or beta-admin identity. Results go to a probe-results container in the run's storage.
param location string = resourceGroup().location
param runId string
@maxLength(12)
param serviceName string
param imageReference string
param pilotPrincipalId string

var tags = { project: 'globalstack-production-scenarios', run: runId }
var blobContributor = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
var blobReader = '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1'

resource app 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = { name: '${serviceName}-app' }
resource analyst 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = { name: '${serviceName}-alpha-analyst' }
resource betaAdmin 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = { name: '${serviceName}-beta-admin' }
resource environment 'Microsoft.App/managedEnvironments@2025-01-01' existing = { name: '${serviceName}-env' }
resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = { name: '${serviceName}images' }
resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' existing = { name: '${serviceName}files' }
resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' existing = { parent: storage, name: 'default' }
resource results 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'probe-results'
  properties: { publicAccess: 'None' }
}
resource analystWriter 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: results
  name: guid(results.id, analyst.id, blobContributor)
  properties: { principalId: analyst.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobContributor) }
}
resource betaWriter 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: results
  name: guid(results.id, betaAdmin.id, blobContributor)
  properties: { principalId: betaAdmin.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobContributor) }
}
resource reader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: results
  name: guid(results.id, pilotPrincipalId, blobReader)
  properties: { principalId: pilotPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobReader) }
}
resource job 'Microsoft.App/jobs@2025-01-01' = {
  name: '${serviceName}-probe'
  location: location
  tags: tags
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${app.id}': {}, '${analyst.id}': {}, '${betaAdmin.id}': {} } }
  properties: {
    environmentId: environment.id
    configuration: {
      triggerType: 'Manual'
      replicaTimeout: 1800
      replicaRetryLimit: 0
      manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 }
      registries: [{ server: registry.properties.loginServer, identity: app.id }]
    }
    template: {
      containers: [{
        name: 'probe'
        image: imageReference
        command: ['node', 'app/probe.mjs']
        resources: { cpu: json('0.25'), memory: '0.5Gi' }
      }]
    }
  }
  dependsOn: [analystWriter, betaWriter, reader]
}

output resultContainerUrl string = '${storage.properties.primaryEndpoints.blob}probe-results'
