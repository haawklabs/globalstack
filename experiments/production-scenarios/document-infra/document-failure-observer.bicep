param namespaceName string
param runId string
param operatorPrincipalId string
param operatorRoleAssignmentName string

resource namespace 'Microsoft.ServiceBus/namespaces@2024-01-01' existing = {
  name: namespaceName
}
resource queue 'Microsoft.ServiceBus/namespaces/queues@2024-01-01' existing = {
  parent: namespace
  name: 'document-failures'
}
resource observerGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: operatorRoleAssignmentName
  scope: queue
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4f6d3b9b-027b-4f4c-9142-0e5a2a2247e0')
    principalId: operatorPrincipalId
    principalType: 'ServicePrincipal'
    description: 'globalstack-production-scenarios:${runId}:failure-observer'
  }
}
output roleAssignmentId string = observerGrant.id
