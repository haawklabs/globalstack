// Per-run foundation: image registry and the two test-caller identities. Deployed before main.bicep so
// their object IDs can be placed in the app's principal map.
param location string = resourceGroup().location
param runId string
@maxLength(12)
param serviceName string

var tags = { project: 'globalstack-production-scenarios', run: runId }

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: '${serviceName}images'
  location: location
  tags: tags
  sku: { name: 'Basic' }
  properties: { adminUserEnabled: false, anonymousPullEnabled: false }
}
resource callers 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = [for name in ['alpha-analyst', 'beta-admin']: {
  name: '${serviceName}-${name}'
  location: location
  tags: tags
}]

output registryName string = registry.name
output loginServer string = registry.properties.loginServer
output alphaAnalyst object = { id: callers[0].id, clientId: callers[0].properties.clientId, principalId: callers[0].properties.principalId }
output betaAdmin object = { id: callers[1].id, clientId: callers[1].properties.clientId, principalId: callers[1].properties.principalId }
