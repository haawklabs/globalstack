// Per-run foundation: image registry and one user-assigned identity per workload, plus a stranger identity
// that is mapped nowhere. Deployed before main.bicep so object IDs can go into caller and approver maps.
param location string = resourceGroup().location
param runId string
@maxLength(10)
param serviceName string

var tags = { project: 'globalstack-production-scenarios', run: runId }
var workloads = ['agent', 'orders', 'approval', 'ops', 'mcp', 'orchestrator', 'stranger']

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: '${serviceName}images'
  location: location
  tags: tags
  sku: { name: 'Basic' }
  properties: { adminUserEnabled: false }
}
resource identities 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = [for name in workloads: {
  name: '${serviceName}-${name}'
  location: location
  tags: tags
}]

output registryName string = registry.name
output loginServer string = registry.properties.loginServer
output identities array = [for (name, i) in workloads: {
  workload: name
  id: identities[i].id
  name: identities[i].name
  clientId: identities[i].properties.clientId
  principalId: identities[i].properties.principalId
}]
