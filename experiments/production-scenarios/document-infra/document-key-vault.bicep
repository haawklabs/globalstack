param serviceName string
param location string
param runId string
param tenantId string
param workerIdentityName string
param roleAssignmentName string

@secure()
param allowedValue string
@secure()
param deniedValue string

resource worker 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: workerIdentityName
}
resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: '${serviceName}-vault'
  location: location
  tags: { project: 'globalstack-production-scenarios', run: runId }
  properties: {
    tenantId: tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
    publicNetworkAccess: 'Enabled'
  }
}
resource allowed 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: vault
  name: 'document-allowed'
  properties: { value: allowedValue, attributes: { enabled: true } }
}
resource denied 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: vault
  name: 'document-denied'
  properties: { value: deniedValue, attributes: { enabled: true } }
}
resource reader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: roleAssignmentName
  scope: allowed
  properties: {
    principalId: worker.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4633458b-17de-408a-b874-0445c86b69e6')
    description: 'globalstack-production-scenarios:${runId}'
  }
}
output vaultUri string = vault.properties.vaultUri
output vaultId string = vault.id
output allowedSecretId string = allowed.id
output deniedSecretId string = denied.id
output readRoleId string = reader.id
