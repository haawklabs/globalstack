param serviceName string
param location string
param runId string
var tags = { project: 'globalstack-production-scenarios', run: runId }
resource egressIp 'Microsoft.Network/publicIPAddresses@2023-09-01' = {
  name: '${serviceName}-egress'
  location: location
  tags: tags
  sku: { name: 'Standard' }
  properties: {
    publicIPAllocationMethod: 'Static'
    publicIPAddressVersion: 'IPv4'
  }
}
resource nat 'Microsoft.Network/natGateways@2023-09-01' = {
  name: '${serviceName}-egress'
  location: location
  tags: tags
  sku: { name: 'Standard' }
  properties: {
    idleTimeoutInMinutes: 4
    publicIpAddresses: [{ id: egressIp.id }]
  }
}
resource network 'Microsoft.Network/virtualNetworks@2023-09-01' = {
  name: '${serviceName}-apps'
  location: location
  tags: tags
  properties: {
    addressSpace: { addressPrefixes: ['10.48.0.0/16'] }
    subnets: [{
      name: 'container-apps'
      properties: {
        addressPrefix: '10.48.0.0/23'
        natGateway: { id: nat.id }
        delegations: [{ name: 'container-apps', properties: { serviceName: 'Microsoft.App/environments' } }]
      }
    }]
  }
}
output infrastructureSubnetId string = '${network.id}/subnets/container-apps'
output egressIpResourceId string = egressIp.id
output egressIpAddress string = egressIp.properties.ipAddress
output natGatewayId string = nat.id
