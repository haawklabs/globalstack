# Azure CLI

Azure CLI support is **`az rest` only**. `az rest` sends one ARM REST request, and you can point it at any URL.

The resource command groups, such as `az group create`, `az storage account create` and `az deployment group create`, are not supported. They need the CLI to be logged in to a registered cloud and they call endpoints of their own choosing. Using them against GlobalStack is not yet verified.

## Without the runner

You need the Azure CLI. You do not need `az login`.

```bash
export GS=http://127.0.0.1:4770
export SUB=00000000-0000-0000-0000-000000000000

az rest --method put \
  --url "$GS/subscriptions/$SUB/resourcegroups/rg-example?api-version=2021-04-01" \
  --body '{"location":"eastus"}' \
  --headers "Authorization=Bearer globalstack-local-token" "Content-Type=application/json" \
  --skip-authorization-header
```

The two parts that matter:

- `--headers "Authorization=Bearer globalstack-local-token"` sends the local token.
- `--skip-authorization-header` stops the CLI from looking for a login of its own.

Read a resource:

```bash
az rest --method get \
  --url "$GS/subscriptions/$SUB/resourcegroups/rg-example?api-version=2021-04-01" \
  --headers "Authorization=Bearer globalstack-local-token" \
  --skip-authorization-header
```

Use `--body @file.json` for larger bodies, for example a deployment request as described in [ARM templates](arm-templates.md).

These commands follow the form the runner uses. They were not run on a host outside the runner in this documentation pass.

## Runner

| | |
|---|---|
| Platform | `azure-cli-rest` |
| Image | `ghcr.io/haawklabs/globalstack/azure-cli-rest:local` (Azure CLI 2.92.0) |
| Compose service | `runner` in `dist/platform-images/azure-cli-rest/docker-compose.yml` |

Project layout:

```text
my-project/
  metadata.json                              optional
  lib/deploy.sh                              your script
  globalstack/azuredeploy.json               copy from the rendered sample
  globalstack/azuredeploy.parameters.json    sets resourceGroupName and storageAccountName
```

The runner runs `lib/deploy.sh` with `bash` and these variables set:

| Variable | Value |
|---|---|
| `ARM_ENDPOINT` | Management API URL |
| `ARM_SUBSCRIPTION_ID`, `ARM_TENANT_ID` | Local identity |
| `AZURE_ACCESS_TOKEN` | Bearer token to send |
| `AZURE_LOCATION` | Location, default `eastus` |
| `GLOBALSTACK_RESOURCE_GROUP_NAME` | `resourceGroupName` from the parameters file |
| `GLOBALSTACK_STORAGE_ACCOUNT_NAME` | `storageAccountName` from the parameters file |
| `AZURE_DEPLOYMENT_OUTPUTS_PATH` | File to write outputs to, as `{"name": {"type": "string", "value": "..."}}` |

Requirements the runner checks:

- `lib/deploy.sh` passes `bash -n` and contains `az rest`, `ARM_SUBSCRIPTION_ID` and `ARM_ENDPOINT`.
- After the script runs, the resource group and the storage account named by the two `GLOBALSTACK_*` variables exist. Create both in the script.
- The script can run twice without failing. The `provider-lifecycle` stage runs it again.

The `destroy` stage deletes the resource group with `az rest --method delete`.

```bash
LOCAL_TASK_PATH=/absolute/path/to/my-project \
  npm run smoke:platform-runners -- --platform=azure-cli-rest
```

## Verified

In the beta run, a script that created a resource group, a storage account and a key vault with `az rest` passed all stages.
