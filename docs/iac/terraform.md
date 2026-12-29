# Terraform

Terraform works with GlobalStack through the **AzAPI provider** (`azure/azapi`). Support for the `azurerm` provider has started and covers a short list of resources; see [azurerm](#azurerm-early-support).

AzAPI sends plain ARM REST requests with the resource type and API version you write in the configuration, which is the surface GlobalStack emulates. `azurerm` makes many extra calls per resource, so each azurerm resource is added only after its whole call sequence works.

## Runner

| | |
|---|---|
| Platform | `azure-terraform-hcl` |
| Image | `ghcr.io/haawklabs/globalstack/azure-terraform-hcl:local` (Terraform 1.17.1, Azure CLI) |
| Compose service | `runner` in `dist/platform-images/azure-terraform-hcl/docker-compose.yml` |

The AzAPI provider requires an HTTPS management endpoint and a credential source. Inside the runner container, the deploy stage:

- starts a TLS proxy on `https://localhost:4771` that forwards to the emulator, with a certificate generated for that run and trusted through `SSL_CERT_FILE`;
- puts a small `az` stand-in on `PATH` that answers `az account get-access-token` with the local token, and sets `ARM_USE_CLI=true`;
- sets `ARM_ENDPOINT`, `ARM_RESOURCE_MANAGER_ENDPOINT`, `ARM_SUBSCRIPTION_ID`, `ARM_TENANT_ID` and `ARM_CLIENT_ID`.

Your configuration stays ordinary AzAPI code. Do not configure endpoints in the `provider` block.

### Project layout

```text
my-project/
  metadata.json                              optional
  lib/provider.tf
  lib/variables.tf
  lib/main.tf
  lib/outputs.tf
  globalstack/azuredeploy.json               copy from the rendered sample
  globalstack/azuredeploy.parameters.json    sets resourceGroupName and storageAccountName
```

`lib/provider.tf`:

```hcl
terraform {
  required_providers {
    azapi = {
      source  = "azure/azapi"
      version = "= 2.13.0"
    }
  }
}

provider "azapi" {
  subscription_id = var.subscription_id
}
```

AzAPI 2.13.0 is the version the sample pins and the one the beta run used. Other versions are not yet verified.

The runner passes four variables on every `apply`, `plan`, `import` and `destroy`. Declare all four in `lib/variables.tf`, or Terraform stops with an undeclared variable error:

| Variable | Value |
|---|---|
| `subscription_id` | The local subscription ID |
| `location` | `AZURE_LOCATION`, default `eastus` |
| `resource_group_name` | `resourceGroupName` from `globalstack/azuredeploy.parameters.json` |
| `storage_account_name` | `storageAccountName` from `globalstack/azuredeploy.parameters.json` |

`lib/main.tf`:

```hcl
resource "azapi_resource" "resource_group" {
  type      = "Microsoft.Resources/resourceGroups@2022-09-01"
  name      = var.resource_group_name
  location  = var.location
  parent_id = "/subscriptions/${var.subscription_id}"
}

resource "azapi_resource" "storage_account" {
  type      = "Microsoft.Storage/storageAccounts@2023-05-01"
  name      = var.storage_account_name
  location  = var.location
  parent_id = azapi_resource.resource_group.id
  body = {
    kind       = "StorageV2"
    sku        = { name = "Standard_LRS" }
    properties = { minimumTlsVersion = "TLS1_2" }
  }
}
```

Requirements the runner checks:

- `terraform fmt -check -recursive` and `terraform validate` pass in `lib/`.
- `resourceGroupName` in the parameters file starts with `rg-`.
- The configuration manages a resource group and a storage account with the names from the variables. The `provider-lifecycle` stage imports both into a clean workspace, and it changes the storage account's `minimumTlsVersion` behind Terraform's back and expects `plan` to report the drift. Keep `minimumTlsVersion` in the storage account body.

You can add any other resources next to these two.

### Run it

```bash
LOCAL_TASK_PATH=/absolute/path/to/my-project \
  npm run smoke:platform-runners -- --platform=azure-terraform-hcl
```

If `apply` fails, read `dist/platform-images/azure-terraform-hcl/reports/native-stderr.log`.

State is kept in the runner's work directory for the length of the run. The runner uses local state; remote backends are not yet verified.

## Without the runner

Running `terraform` on your host against `npx globalstack start` is not yet verified. AzAPI refuses a plain HTTP management endpoint, so you would need your own TLS proxy in front of port 4770, a certificate your system trusts, and a credential source that returns the local token. The runner's `templates/runner/stages/arm-contract/common.sh` shows how it does this.

## Verified

In the beta run, a project with a resource group, a storage account and a key vault (with a `response_export_values` output) passed all stages: apply, refresh plan, repeated apply, drift detection and reconcile, import into a clean workspace, and destroy.

## azurerm (early support)

Verified with azurerm 4.81.0 and Terraform 1.17.1: `apply`, a `plan` with no changes and `destroy` for `azurerm_resource_group`, `azurerm_storage_account`, `azurerm_storage_container`, `azurerm_storage_queue`, `azurerm_key_vault` (access policy and RBAC mode), `azurerm_key_vault_access_policy`, `azurerm_key_vault_secret`, `azurerm_role_assignment` with a built-in role name, `azurerm_virtual_network`, `azurerm_subnet`, `azurerm_network_security_group`, `azurerm_network_security_rule`, `azurerm_subnet_network_security_group_association`, `azurerm_public_ip`, `azurerm_private_dns_zone`, `azurerm_private_dns_zone_virtual_network_link` `azurerm_private_endpoint` (with a DNS zone group), `azurerm_service_plan`, `azurerm_linux_web_app` and `azurerm_linux_function_app` (both with app settings), `azurerm_servicebus_namespace`, `azurerm_servicebus_queue`, `azurerm_servicebus_topic`, `azurerm_servicebus_subscription`, `azurerm_eventhub_namespace`, `azurerm_eventhub`, `azurerm_eventhub_consumer_group`, `azurerm_cosmosdb_account`, `azurerm_cosmosdb_sql_database`, `azurerm_cosmosdb_sql_container`, `azurerm_route_table`, `azurerm_route`, `azurerm_subnet_route_table_association`, `azurerm_user_assigned_identity`, `azurerm_container_registry`, `azurerm_lb`, `azurerm_lb_backend_address_pool`, `azurerm_lb_probe`, `azurerm_lb_rule`, `azurerm_log_analytics_workspace` and `azurerm_application_insights`, with default provider settings. Network resources are control-plane records: no traffic is routed or filtered. A site created this way answers on the Functions and App Service port under `<app>.azurewebsites.net`; azurerm does not deploy code, so a Function App has no functions until you publish some. Site log, auth, backup and storage mount settings are stored and returned but do not change how the local site runs. Cosmos DB databases and containers are created at once and answer 200 and 204 where Azure answers 202 and finishes in the background. The Event Hubs responses follow the published REST reference and are not yet checked against Azure captures. The emulator stores `azurerm_cosmosdb_sql_stored_procedure` as a management record without executing the script. This resource has not been verified with Terraform. Other azurerm resources are not supported yet. There is no azurerm runner platform yet, so you run Terraform yourself.

Storage accounts support `GET accountMigrations/default` with the current SKU (null if omitted) and no migration status. Starting a migration is unsupported. The subscription list of deleted workspaces is empty. Key Vault accepts repeated leading slashes and a trailing slash for the latest version. Cognitive Services purge returns 204 for an absent account and 409 for a live account in the group.

From a container on a network without egress, azurerm runs with default provider settings through the proxy for Azure hostnames and installs from a provider mirror on disk; see [Terraform without network access](terraform-offline.md). The rest of this section is about one machine.

azurerm needs HTTPS. Start the emulator with `npx globalstack start --tls` and use its HTTPS listener (`localhost:4771`) and certificate, described in [Configuration](../configuration.md#https-for-the-management-api). You can also put your own TLS proxy in front of the emulator, as long as it keeps the `Host` header and sets `x-forwarded-proto: https`. Its certificate must cover `localhost`, `*.blob.localhost`, `*.queue.localhost`, `*.table.localhost` and `*.vault.localhost`, and Terraform must trust it through `SSL_CERT_FILE`. Start the full emulator (`node apps/emulator/server.mjs`), which includes the storage and Key Vault data planes.

```hcl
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
```

| Variable | Value |
|---|---|
| `ARM_METADATA_HOSTNAME` | Host and port of the HTTPS listener, for example `localhost:4771` |
| `ARM_SUBSCRIPTION_ID`, `ARM_TENANT_ID` | `00000000-0000-0000-0000-000000000000` |
| `ARM_CLIENT_ID` | `11111111-1111-1111-1111-111111111111` |
| `ARM_CLIENT_SECRET` | `globalstack` |
| `SSL_CERT_FILE` | The certificate, by default `~/.globalstack/tls/globalstack-local.crt` |

azurerm follows the storage endpoints an account reports. For azurerm, GlobalStack reports them as `https://<account>.<service>.localhost:<port>/` on the port azurerm used, so storage requests return to the emulator and never reach an Azure host. The machine that runs Terraform must resolve `*.localhost` to the loopback address; inside a container on a bridge network that needs `--add-host` entries or host networking. `GLOBALSTACK_STORAGE_ENDPOINT_SUFFIX` applies the same endpoints for every client; see [configuration](../configuration.md).

Key Vault works the same way: azurerm gets a `vaultUri` of `https://<vault>.vault.localhost:<port>/`, the management port serves that host, and secret identifiers carry it. Other clients keep `https://<vault>.vault.azure.net/`. `terraform destroy` soft-deletes the vault and then purges it, as it does on Azure. A deleted vault keeps its name taken until it is purged or recovered; recovering a vault does not bring its secrets back, and purge protection is not enforced.
