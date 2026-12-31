# Terraform

Terraform works with AzAPI and [azurerm](#azurerm). The runner uses AzAPI. Run Terraform yourself for `azurerm`.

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

The runner sample and beta run used AzAPI 2.13.0. AzAPI 2.14.0 and 2.7.0 passed the Terraform client test in December 2026.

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

For AzAPI, use a trusted HTTPS endpoint and a credential source that returns the local token. See the runner file `templates/runner/stages/arm-contract/common.sh` for an example.

## Verified with AzAPI

In the beta run, a project with a resource group, a storage account and a key vault (with a `response_export_values` output) passed all stages: apply, refresh plan, repeated apply, drift detection and reconcile, import into a clean workspace, and destroy.

## azurerm

In December 2026, Terraform 1.17.1 passed 47 of 49 examples with each provider version, `azurerm` 5.16.0 and 4.81.0. Each passing run applied the configuration, applied a change and then ran `destroy`. A `plan` after each apply showed no changes. One example requires an Azure OpenAI model deployment that GlobalStack deliberately refuses. The other needs Data Lake (`dfs`) paths, which GlobalStack does not implement.

| Area | Resource types in the passing examples |
|---|---|
| Access and policy | `azurerm_management_lock`, `azurerm_policy_definition`, `azurerm_resource_group_policy_assignment`, `azurerm_role_assignment`, `azurerm_role_definition`, `azurerm_user_assigned_identity` |
| Apps | `azurerm_app_configuration`, `azurerm_function_app_flex_consumption`, `azurerm_linux_function_app`, `azurerm_logic_app_workflow`, `azurerm_service_plan`, `azurerm_static_web_app`, `azurerm_windows_web_app` |
| Compute | `azurerm_linux_virtual_machine`, `azurerm_linux_virtual_machine_scale_set`, `azurerm_managed_disk` |
| Containers | `azurerm_container_app`, `azurerm_container_app_environment`, `azurerm_container_app_job`, `azurerm_container_group`, `azurerm_container_registry`, `azurerm_kubernetes_cluster` |
| Cosmos DB | `azurerm_cosmosdb_account`, `azurerm_cosmosdb_sql_container`, `azurerm_cosmosdb_sql_database` |
| Data and search | `azurerm_data_factory`, `azurerm_databricks_workspace`, `azurerm_managed_redis`, `azurerm_redis_cache`, `azurerm_search_service` |
| DNS | `azurerm_dns_a_record`, `azurerm_dns_zone`, `azurerm_private_dns_zone`, `azurerm_private_dns_zone_virtual_network_link` |
| Gateways and delivery | `azurerm_api_management`, `azurerm_api_management_api`, `azurerm_application_gateway`, `azurerm_cdn_frontdoor_endpoint`, `azurerm_cdn_frontdoor_profile`, `azurerm_web_application_firewall_policy` |
| Groups and secrets | `azurerm_resource_group`, `azurerm_key_vault`, `azurerm_key_vault_secret` |
| Messaging | `azurerm_eventgrid_system_topic`, `azurerm_eventgrid_topic`, `azurerm_eventhub`, `azurerm_eventhub_namespace`, `azurerm_iothub`, `azurerm_servicebus_namespace`, `azurerm_servicebus_queue`, `azurerm_servicebus_topic` |
| Monitoring | `azurerm_application_insights`, `azurerm_log_analytics_workspace`, `azurerm_monitor_action_group`, `azurerm_monitor_activity_log_alert`, `azurerm_monitor_diagnostic_setting` |
| Networking | `azurerm_nat_gateway`, `azurerm_network_interface`, `azurerm_private_endpoint`, `azurerm_public_ip`, `azurerm_public_ip_prefix`, `azurerm_subnet`, `azurerm_virtual_network` |
| Relational databases | `azurerm_mssql_database`, `azurerm_mssql_server`, `azurerm_mysql_flexible_database`, `azurerm_mysql_flexible_server`, `azurerm_postgresql_flexible_server`, `azurerm_postgresql_flexible_server_database` |
| Storage | `azurerm_storage_account`, `azurerm_storage_container`, `azurerm_storage_queue`, `azurerm_storage_share`, `azurerm_storage_table` |

Earlier checks with Terraform 1.17.1 and azurerm 4.81.0 used default provider settings. They covered apply, a plan with no changes and destroy for the following additional resources.

- Access and apps included `azurerm_key_vault_access_policy` and `azurerm_linux_web_app`.
- Messaging included `azurerm_servicebus_subscription` and `azurerm_eventhub_consumer_group`.
- Networking included `azurerm_network_security_group`, `azurerm_network_security_rule`, `azurerm_subnet_network_security_group_association`, `azurerm_route_table`, `azurerm_route` and `azurerm_subnet_route_table_association`.
- Load balancing included `azurerm_lb`, `azurerm_lb_backend_address_pool`, `azurerm_lb_probe` and `azurerm_lb_rule`.

Those checks also covered Key Vault access policies and RBAC, a built-in role name for role assignment, a private endpoint with a DNS zone group and app settings on Linux web and function apps.

- SQL database reads return the service objective in `requestedServiceObjectiveName` and `currentServiceObjectiveName`. For example, `S0` returns a Standard SKU with capacity 10.
- Network records do not route or filter traffic. Event Hubs responses follow the REST reference and have not been checked against captures.
- Sites answer at `<app>.azurewebsites.net` on the Functions and App Service port. The provider does not publish code. Function Apps stay empty until you publish functions. The emulator stores and returns log, auth, backup and storage mount settings without applying them at runtime.
- On EnableTable accounts, `azurerm_cosmosdb_table` and its throughput are management records only. There is no Cosmos DB Table data plane and table writes leave NoSQL databases unchanged.
- Cosmos DB database and container operations complete immediately with 200 or 204. Throughput can change where the database or container has its own; switching between manual and autoscale is refused. GlobalStack stores `azurerm_cosmosdb_sql_stored_procedure` as a management record without running the script. This resource remains unverified with Terraform.

Storage accounts support `GET accountMigrations/default` with the current SKU (null if omitted) and no migration status. Direct Standard redundancy changes within a supported group are available. Migration requests remain unsupported. Empty SMB protocol fields are omitted on file service writes. The subscription list of deleted workspaces is empty. Key Vault accepts repeated leading slashes and a trailing slash for the latest version. Cognitive Services purge returns 204 for an absent account and 409 for a live account in the group.

From a container on a network without egress, azurerm runs with default provider settings through the proxy for Azure hostnames and installs from a provider mirror on disk; see [Terraform without network access](terraform-offline.md). The rest of this section is about one machine.

azurerm needs HTTPS. Start the emulator with `npx globalstack start --tls` and use its HTTPS listener (`localhost:4771`) and certificate, described in [Configuration](../configuration.md#https-for-the-management-api). You can also put your own TLS proxy in front of the emulator, as long as it keeps the `Host` header and sets `x-forwarded-proto: https`. Its certificate must cover `localhost`, `*.blob.localhost`, `*.queue.localhost`, `*.table.localhost` and `*.vault.localhost`, and Terraform must trust it through `SSL_CERT_FILE`. Start the full emulator (`node apps/emulator/server.mjs`), which includes the storage and Key Vault data planes.

```hcl
terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "= 5.16.0"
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

Key Vault works the same way: azurerm gets a `vaultUri` of `https://<vault>.vault.localhost:<port>/`, the management port serves that host, and secret identifiers carry it. Other clients keep `https://<vault>.vault.azure.net/`. `terraform destroy` soft-deletes the vault and then purges it. A deleted vault reserves its name until recovery, purge, or retention expiry. Recovery restores the vault properties, access policies, and versions of secrets, keys, and certificates; its tags are the ones that the recovery request sends. Purge protection blocks early purge of the vault and its soft-deleted secrets.
