// Private networking for the landing storage, PostgreSQL and Language: a VNet with integration subnets
// for Functions and Container Apps, private endpoints and private DNS. Only deployed when privateNetworking is true.
param location string
param serviceName string
param tags object
param storageId string
param postgresId string
param languageId string

resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: '${serviceName}-vnet'
  location: location
  tags: tags
  properties: {
    addressSpace: { addressPrefixes: ['10.50.0.0/16'] }
    subnets: [
      { name: 'functions', properties: { addressPrefix: '10.50.1.0/24', delegations: [{ name: 'web', properties: { serviceName: 'Microsoft.Web/serverFarms' } }] } }
      { name: 'apps', properties: { addressPrefix: '10.50.2.0/23', delegations: [{ name: 'apps', properties: { serviceName: 'Microsoft.App/environments' } }] } }
      { name: 'endpoints', properties: { addressPrefix: '10.50.4.0/24', privateEndpointNetworkPolicies: 'Disabled' } }
    ]
  }
}
var endpoints = [
  { name: 'blob', target: storageId, group: 'blob', zone: 'privatelink.blob.${environment().suffixes.storage}' }
  { name: 'postgres', target: postgresId, group: 'postgresqlServer', zone: 'privatelink.postgres.database.azure.com' }
  { name: 'language', target: languageId, group: 'account', zone: 'privatelink.cognitiveservices.azure.com' }
]
resource zones 'Microsoft.Network/privateDnsZones@2024-06-01' = [for item in endpoints: {
  name: item.zone
  location: 'global'
  tags: tags
}]
resource links 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2024-06-01' = [for (item, i) in endpoints: {
  parent: zones[i]
  name: '${serviceName}-link'
  location: 'global'
  tags: tags
  properties: { registrationEnabled: false, virtualNetwork: { id: vnet.id } }
}]
resource privateEndpoints 'Microsoft.Network/privateEndpoints@2024-05-01' = [for item in endpoints: {
  name: '${serviceName}-pe-${item.name}'
  location: location
  tags: tags
  properties: {
    subnet: { id: '${vnet.id}/subnets/endpoints' }
    privateLinkServiceConnections: [{ name: item.name, properties: { privateLinkServiceId: item.target, groupIds: [item.group] } }]
  }
}]
resource zoneGroups 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = [for (item, i) in endpoints: {
  parent: privateEndpoints[i]
  name: 'default'
  properties: { privateDnsZoneConfigs: [{ name: item.name, properties: { privateDnsZoneId: zones[i].id } }] }
}]

output functionsSubnetId string = '${vnet.id}/subnets/functions'
output appsSubnetId string = '${vnet.id}/subnets/apps'
