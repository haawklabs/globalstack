terraform {
  required_providers {
    azapi = {
      source  = "azure/azapi"
      version = "= 2.7.0"
    }
  }
}

provider "azapi" {
  skip_provider_registration = true
}

variable "subscription" {
  type = string
}

resource "azapi_resource" "group" {
  type      = "Microsoft.Resources/resourceGroups@2022-09-01"
  name      = "gs-azapi"
  parent_id = "/subscriptions/${var.subscription}"
  location  = "eastus"
  tags      = { stage = "managed" }
}
