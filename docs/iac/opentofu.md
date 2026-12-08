# OpenTofu

OpenTofu works with GlobalStack through the **AzAPI provider** (`azure/azapi`) only. The `azurerm` provider is not supported and has not been tested.

AzAPI sends plain ARM REST requests with the resource type and API version you write in the configuration, which is the surface GlobalStack emulates. `azurerm` makes many extra calls per resource that GlobalStack does not claim to answer.

The setup is the same as for [Terraform](terraform.md), with the `tofu` binary. The `terraform {}` block name in `provider.tf` stays as it is; OpenTofu reads it.

## Runner

| | |
|---|---|
| Platform | `azure-opentofu-hcl` |
| Image | `ghcr.io/haawklabs/globalstack/azure-opentofu-hcl:local` (OpenTofu 1.13.2, Azure CLI) |
| Compose service | `runner` in `dist/platform-images/azure-opentofu-hcl/docker-compose.yml` |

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

The runner passes four variables on every `apply`, `plan`, `import` and `destroy`. Declare all four in `lib/variables.tf`, or OpenTofu stops with an undeclared variable error:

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

- `tofu fmt -check -recursive` and `tofu validate` pass in `lib/`.
- `resourceGroupName` in the parameters file starts with `rg-`.
- The configuration manages a resource group and a storage account with the names from the variables. The `provider-lifecycle` stage imports both into a clean workspace, and it changes the storage account's `minimumTlsVersion` behind OpenTofu's back and expects `plan` to report the drift. Keep `minimumTlsVersion` in the storage account body.

You can add any other resources next to these two.

### Run it

```bash
LOCAL_TASK_PATH=/absolute/path/to/my-project \
  npm run smoke:platform-runners -- --platform=azure-opentofu-hcl
```

If `apply` fails, read `dist/platform-images/azure-opentofu-hcl/reports/native-stderr.log`.

State is kept in the runner's work directory for the length of the run. The runner uses local state; remote backends are not yet verified.

## Without the runner

Running `tofu` on your host against `npx globalstack start` is not yet verified. AzAPI refuses a plain HTTP management endpoint, so you would need your own TLS proxy in front of port 4770, a certificate your system trusts, and a credential source that returns the local token. The runner's `templates/runner/stages/arm-contract/common.sh` shows how it does this.

## Verified

In the beta run, a project with a resource group, a storage account and a key vault (with a `response_export_values` output) passed all stages: apply, refresh plan, repeated apply, drift detection and reconcile, import into a clean workspace, and destroy.
