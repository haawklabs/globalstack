// Per-run foundation for the AI gateway scenario: image registry, the stub identity and one caller identity per team.
// Deployed before main.bicep so the team principal IDs can be bound to their APIM products.
param location string = resourceGroup().location
param runId string
@maxLength(12)
param serviceName string
param teamNames array = ['alpha', 'beta', 'gamma']

var tags = { project: 'globalstack-production-scenarios', run: runId }

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: '${serviceName}images'
  location: location
  tags: tags
  sku: { name: 'Basic' }
  properties: { adminUserEnabled: false, anonymousPullEnabled: false }
}
resource stubs 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: '${serviceName}-stubs'
  location: location
  tags: tags
}
resource teams 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = [for name in teamNames: {
  name: '${serviceName}-team-${name}'
  location: location
  tags: tags
}]

output registryName string = registry.name
output loginServer string = registry.properties.loginServer
output stubIdentity object = { id: stubs.id, clientId: stubs.properties.clientId, principalId: stubs.properties.principalId }
output teams array = [for (name, i) in teamNames: { name: name, id: teams[i].id, clientId: teams[i].properties.clientId, principalId: teams[i].properties.principalId }]
