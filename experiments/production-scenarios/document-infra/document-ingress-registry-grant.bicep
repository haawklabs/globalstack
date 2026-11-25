param registryName string
param ingressIdentityName string
param roleAssignmentName string
param runId string

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = { name: registryName }
resource ingress 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = { name: ingressIdentityName }

resource grant 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: roleAssignmentName
  scope: registry
  properties: {
    principalId: ingress.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
    description: 'globalstack-production-scenarios:${runId}'
  }
}

output registryPullRoleId string = grant.id
