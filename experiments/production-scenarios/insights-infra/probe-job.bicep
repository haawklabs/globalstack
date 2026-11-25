// Azure-only test harness: a manual Container Apps job that calls the copilot under the north, south or
// unmapped caller identity. Results go to the probe-results container in the run's storage.
param location string = resourceGroup().location
param runId string
@maxLength(12)
param serviceName string
param imageReference string

var tags = { project: 'globalstack-production-scenarios', run: runId }
var blobContributor = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
var callerNames = ['north-manager', 'south-manager', 'unmapped-caller']

resource callers 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = [for name in callerNames: { name: '${serviceName}-${name}' }]
resource copilotIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = { name: '${serviceName}-copilot' }
resource environment 'Microsoft.App/managedEnvironments@2025-01-01' existing = { name: '${serviceName}-env' }
resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = { name: '${serviceName}images' }
resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' existing = { name: '${serviceName}data' }
resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' existing = { parent: storage, name: 'default' }
resource results 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' existing = { parent: blobService, name: 'probe-results' }
resource writers 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for (name, i) in callerNames: {
  scope: results
  name: guid(results.id, callers[i].id, blobContributor)
  properties: { principalId: callers[i].properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobContributor) }
}]
resource job 'Microsoft.App/jobs@2025-01-01' = {
  name: '${serviceName}-probe'
  location: location
  tags: tags
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${copilotIdentity.id}': {}, '${callers[0].id}': {}, '${callers[1].id}': {}, '${callers[2].id}': {} } }
  properties: {
    environmentId: environment.id
    configuration: {
      triggerType: 'Manual'
      replicaTimeout: 1800
      replicaRetryLimit: 0
      manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 }
      registries: [{ server: registry.properties.loginServer, identity: copilotIdentity.id }]
    }
    template: {
      containers: [{
        name: 'probe'
        image: imageReference
        command: ['node', 'copilot/probe.mjs']
        resources: { cpu: json('0.25'), memory: '0.5Gi' }
      }]
    }
  }
  dependsOn: [writers]
}

output resultContainerUrl string = '${storage.properties.primaryEndpoints.blob}probe-results'
