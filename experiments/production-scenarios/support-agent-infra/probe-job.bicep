// Azure-only test harness: a manual Container Apps job that calls the services under a workload identity
// (agent, orchestrator) or the unmapped stranger identity. Results go to a probe-results blob container.
param location string = resourceGroup().location
param runId string
@maxLength(10)
param serviceName string
param imageReference string
param pilotPrincipalId string

var tags = { project: 'globalstack-production-scenarios', run: runId }
var blobContributor = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
var blobReader = '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1'
var callers = ['agent', 'orchestrator', 'stranger']

resource ops 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = { name: '${serviceName}-ops' }
resource identities 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = [for name in callers: { name: '${serviceName}-${name}' }]
resource environment 'Microsoft.App/managedEnvironments@2025-01-01' existing = { name: '${serviceName}-env' }
resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = { name: '${serviceName}images' }
resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' existing = { name: '${serviceName}host' }
resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' existing = { parent: storage, name: 'default' }
resource results 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'probe-results'
  properties: { publicAccess: 'None' }
}
resource writers 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for (name, i) in callers: {
  scope: results
  name: guid(results.id, identities[i].id, blobContributor)
  properties: { principalId: identities[i].properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobContributor) }
}]
resource reader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: results
  name: guid(results.id, pilotPrincipalId, blobReader)
  properties: { principalId: pilotPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobReader) }
}
resource job 'Microsoft.App/jobs@2025-01-01' = {
  name: '${serviceName}-probe'
  location: location
  tags: tags
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${ops.id}': {}, '${identities[0].id}': {}, '${identities[1].id}': {}, '${identities[2].id}': {} } }
  properties: {
    environmentId: environment.id
    configuration: {
      triggerType: 'Manual'
      replicaTimeout: 1800
      replicaRetryLimit: 0
      manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 }
      registries: [{ server: registry.properties.loginServer, identity: ops.id }]
    }
    template: {
      containers: [{
        name: 'probe'
        image: imageReference
        command: ['node', 'apps/probe.mjs']
        resources: { cpu: json('0.25'), memory: '0.5Gi' }
      }]
    }
  }
  dependsOn: [writers, reader]
}

output resultContainerUrl string = '${storage.properties.primaryEndpoints.blob}probe-results'
output callers array = [for (name, i) in callers: { caller: name, clientId: identities[i].properties.clientId }]
