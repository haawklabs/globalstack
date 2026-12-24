param accountName string
param stage string = 'initial'
param location string = resourceGroup().location

resource account 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: accountName
  location: location
  tags: { stage: stage }
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
}

output blobEndpoint string = account.properties.primaryEndpoints.blob
