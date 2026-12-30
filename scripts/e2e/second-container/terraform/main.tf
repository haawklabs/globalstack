terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "5.16.0"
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

resource "azurerm_servicebus_namespace" "main" {
  name                = "gsctfbus01"
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
  sku                 = "Standard"
}

resource "azurerm_servicebus_topic" "orders" {
  name         = "orders"
  namespace_id = azurerm_servicebus_namespace.main.id
}

resource "azurerm_servicebus_subscription" "audit" {
  name               = "audit"
  topic_id           = azurerm_servicebus_topic.orders.id
  max_delivery_count = 10
}

resource "azurerm_servicebus_subscription_rule" "all" {
  name            = "all"
  subscription_id = azurerm_servicebus_subscription.audit.id
  filter_type     = "SqlFilter"
  sql_filter      = "1=1"
}
