// Per-run foundation: image registry, workload identities and test-caller identities. Deployed first so
// object IDs can go into the principal map and the database bootstrap.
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
  properties: { adminUserEnabled: false }
}
resource identities 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = [for name in ['processor', 'copilot', 'dbadmin', 'north-manager', 'south-manager', 'unmapped-caller']: {
  name: '${serviceName}-${name}'
  location: location
  tags: tags
}]

output registryName string = registry.name
output loginServer string = registry.properties.loginServer
output processor object = { name: identities[0].name, id: identities[0].id, clientId: identities[0].properties.clientId, principalId: identities[0].properties.principalId }
output copilot object = { name: identities[1].name, id: identities[1].id, clientId: identities[1].properties.clientId, principalId: identities[1].properties.principalId }
output dbAdmin object = { name: identities[2].name, id: identities[2].id, clientId: identities[2].properties.clientId, principalId: identities[2].properties.principalId }
output northManager object = { name: identities[3].name, id: identities[3].id, clientId: identities[3].properties.clientId, principalId: identities[3].properties.principalId }
output southManager object = { name: identities[4].name, id: identities[4].id, clientId: identities[4].properties.clientId, principalId: identities[4].properties.principalId }
output unmappedCaller object = { name: identities[5].name, id: identities[5].id, clientId: identities[5].properties.clientId, principalId: identities[5].properties.principalId }
