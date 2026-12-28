# Bicep

GlobalStack does not read `.bicep` files. Bicep is compiled to an ARM template first, and the template is deployed through the management API. This is also what Azure does.

## Without the runner

You need the Bicep CLI, either standalone (`bicep`) or through the Azure CLI (`az bicep`).

```bash
bicep build main.bicep --outfile main.json
```

or

```bash
az bicep build --file main.bicep --outfile main.json
```

Then deploy `main.json` as shown in [ARM templates](arm-templates.md). If `main.bicep` has `targetScope = 'subscription'`, use the subscription-scope deployment URL and add a `location` to the request body.

`az deployment group create` and `az deployment sub create` need the Azure CLI to be logged in to a registered cloud, as described in [Azure CLI](azure-cli.md). `az deployment group create --template-file main.json` with a template compiled beforehand works. Passing the `.bicep` file itself is not verified. `az rest` and `curl` can send the compiled template too.

## Runner

| | |
|---|---|
| Platform | `azure-bicep` |
| Image | `ghcr.io/haawklabs/globalstack/azure-bicep:local` (Azure CLI 2.92.0, Bicep 0.48.1) |
| Compose service | `runner` in `dist/platform-images/azure-bicep/docker-compose.yml` |

Project layout:

```text
my-project/
  metadata.json          optional
  lib/main.bicep         entry file, subscription scope
  lib/parameters.json    ARM parameters file
  lib/*.bicep            modules that main.bicep references
```

Requirements the runner checks:

- `lib/main.bicep` and `lib/parameters.json` exist and `main.bicep` compiles.
- The runner deploys the compiled template at **subscription scope**. Write `main.bicep` with `targetScope = 'subscription'`, create the resource group in it, and put the other resources in a module scoped to that group.
- `lib/parameters.json` sets `resourceGroupName`, and the value starts with `rg-`.
- If `lib/parameters.json` sets `location`, it equals `AZURE_LOCATION` (default `eastus`).

A minimal `lib/main.bicep`:

```bicep
targetScope = 'subscription'

param location string = 'eastus'
param resourceGroupName string = 'rg-my-project'
param storageAccountName string = 'stmyproject01'

resource rg 'Microsoft.Resources/resourceGroups@2022-09-01' = {
  name: resourceGroupName
  location: location
}

module workload './workload.bicep' = {
  name: 'workload'
  scope: rg
  params: {
    location: location
    storageAccountName: storageAccountName
  }
}

output resourceGroupName string = resourceGroupName
```

`lib/parameters.json`:

```json
{
  "$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#",
  "contentVersion": "1.0.0.0",
  "parameters": {
    "location": { "value": "eastus" },
    "resourceGroupName": { "value": "rg-my-project" },
    "storageAccountName": { "value": "stmyproject01" }
  }
}
```

Run it:

```bash
LOCAL_TASK_PATH=/absolute/path/to/my-project \
  npm run smoke:platform-runners -- --platform=azure-bicep
```

The compiled template is saved as `dist/platform-images/azure-bicep/reports/main.azuredeploy.json`, which helps when a deployment fails on a resource the emulator does not support.

## Verified

In the beta run, a project with a resource group, a storage account and a key vault in a module passed all stages on Bicep 0.48.1. Other resource types depend on the service; see [Services](../services/README.md).
