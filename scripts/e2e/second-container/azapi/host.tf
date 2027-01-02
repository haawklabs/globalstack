resource "azapi_resource" "host_storage" {
  type      = "Microsoft.Storage/storageAccounts@2023-05-01"
  name      = "gsazapihoststore"
  parent_id = azapi_resource.group.id
  location  = "eastus"
  body = {
    kind = "StorageV2"
    sku  = { name = "Standard_LRS" }
  }
}

resource "azapi_resource" "host_network" {
  type      = "Microsoft.Network/virtualNetworks@2023-09-01"
  name      = "gs-azapi-host-net"
  parent_id = azapi_resource.group.id
  location  = "eastus"
  body = {
    properties = {
      addressSpace = { addressPrefixes = ["10.31.0.0/24"] }
    }
  }
}
