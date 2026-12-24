terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "= 4.81.0"
    }
  }
}

provider "azurerm" {
  features {}
}

resource "azurerm_resource_group" "main" {
  name     = "gsc-tf-rg"
  location = "eastus"
  tags     = { stage = "desired" }
}

resource "azurerm_storage_account" "main" {
  name                     = "gsctfstore01"
  resource_group_name      = azurerm_resource_group.main.name
  location                 = azurerm_resource_group.main.location
  account_tier             = "Standard"
  account_replication_type = "LRS"
}

resource "azurerm_storage_container" "data" {
  name               = "data"
  storage_account_id = azurerm_storage_account.main.id
}

output "blob_endpoint" {
  value = azurerm_storage_account.main.primary_blob_endpoint
}
