targetScope = 'subscription'

@minLength(1)
param environmentName string
param location string

resource group 'Microsoft.Resources/resourceGroups@2022-09-01' = {
  name: 'rg-${environmentName}'
  location: location
  tags: { 'azd-env-name': environmentName }
}

module storage 'storage.bicep' = {
  name: 'storage'
  scope: group
  params: { location: location, name: 'st${uniqueString(group.id)}' }
}

output AZURE_STORAGE_ACCOUNT string = storage.outputs.name
