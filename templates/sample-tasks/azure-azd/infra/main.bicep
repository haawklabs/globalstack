targetScope = 'subscription'

@minLength(1)
param environmentName string
param location string
param resourceGroupName string
param storageAccountName string

resource group 'Microsoft.Resources/resourceGroups@2022-09-01' = {
  name: resourceGroupName
  location: location
  tags: { 'azd-env-name': environmentName, purpose: 'globalstack-platform-runner-smoke' }
}

module storage 'storage.bicep' = {
  name: 'storage'
  scope: group
  params: { location: location, name: storageAccountName }
}

output AZURE_RESOURCE_GROUP string = group.name
output AZURE_STORAGE_ACCOUNT string = storage.outputs.name
