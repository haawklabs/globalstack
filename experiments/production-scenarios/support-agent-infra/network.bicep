// Private networking for scenario 3, deployed only when main.bicep sets privateNetworking: a VNet with
// Container Apps, Functions and private endpoint subnets, and private endpoints plus DNS for SQL, Cosmos,
// Key Vault and Service Bus (Premium). GlobalStack does not emulate private endpoints yet (issue #155).
param location string
param serviceName string
param tags object
param sqlServerId string
param cosmosAccountId string
param keyVaultId string
param serviceBusId string

var endpoints = [
  { name: 'sql', id: sqlServerId, group: 'sqlServer', zone: 'privatelink${environment().suffixes.sqlServerHostname}' }
  { name: 'cosmos', id: cosmosAccountId, group: 'Sql', zone: 'privatelink.documents.azure.com' }
  { name: 'vault', id: keyVaultId, group: 'vault', zone: 'privatelink.vaultcore.azure.net' }
  { name: 'bus', id: serviceBusId, group: 'namespace', zone: 'privatelink.servicebus.windows.net' }
]

resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: '${serviceName}-vnet'
  location: location
  tags: tags
  properties: {
    addressSpace: { addressPrefixes: ['10.40.0.0/16'] }
    subnets: [
      { name: 'apps', properties: { addressPrefix: '10.40.0.0/23', delegations: [{ name: 'apps', properties: { serviceName: 'Microsoft.App/environments' } }] } }
      { name: 'functions', properties: { addressPrefix: '10.40.2.0/24', delegations: [{ name: 'functions', properties: { serviceName: 'Microsoft.Web/serverFarms' } }] } }
      { name: 'endpoints', properties: { addressPrefix: '10.40.3.0/24', privateEndpointNetworkPolicies: 'Disabled' } }
    ]
  }
}
resource zones 'Microsoft.Network/privateDnsZones@2024-06-01' = [for item in endpoints: {
  name: item.zone
  location: 'global'
  tags: tags
}]
resource links 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2024-06-01' = [for (item, i) in endpoints: {
  parent: zones[i]
  name: '${serviceName}-link'
  location: 'global'
  properties: { registrationEnabled: false, virtualNetwork: { id: vnet.id } }
}]
resource privateEndpoints 'Microsoft.Network/privateEndpoints@2024-05-01' = [for item in endpoints: {
  name: '${serviceName}-pe-${item.name}'
  location: location
  tags: tags
  properties: {
    subnet: { id: '${vnet.id}/subnets/endpoints' }
    privateLinkServiceConnections: [{ name: item.name, properties: { privateLinkServiceId: item.id, groupIds: [item.group] } }]
  }
}]
resource zoneGroups 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = [for (item, i) in endpoints: {
  parent: privateEndpoints[i]
  name: 'default'
  properties: { privateDnsZoneConfigs: [{ name: item.name, properties: { privateDnsZoneId: zones[i].id } }] }
}]

output appsSubnetId string = '${vnet.id}/subnets/apps'
output functionsSubnetId string = '${vnet.id}/subnets/functions'
