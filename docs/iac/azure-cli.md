# Azure CLI

The Azure CLI works against GlobalStack in two ways: registered as a cloud, so ordinary commands such as `az group create` run unchanged, or through `az rest` with no sign-in at all.

## Registered cloud

The CLI needs HTTPS, so start the emulator with its HTTPS listener:

```bash
npx globalstack start --tls
```

In another shell, register the cloud and sign in:

```bash
eval "$(npx globalstack env --tool az)"
```

PowerShell: `npx globalstack env --tool az --shell powershell | Invoke-Expression`.

`globalstack env --tool az` prints these steps for the running instance:

- `AZURE_CONFIG_DIR` is set to `~/.globalstack/azure-cli`, so the CLI keeps this cloud and sign-in apart from your Azure sign-in. Other shells are not affected.
- `REQUESTS_CA_BUNDLE` is set to the local certificate. In this shell the CLI trusts only GlobalStack.
- `az cloud register --name GlobalStack --endpoint-resource-manager https://localhost:4771` reads the other endpoints from the emulator.
- `az config set core.instance_discovery=false` stops the sign-in from asking Microsoft about the local authority.
- `az login --service-principal` signs in with the local identity.

Then use the CLI as usual:

```bash
az group create --name rg-example --location eastus
```

Verified with Azure CLI 2.92.0, with no request leaving the machine: `az group create`, `list`, `show`, `exists` and `delete`; `az storage account check-name`, `create`, `show`, `list`, `update`, `keys list` and `show-connection-string`; `az keyvault create`, `show` and `list`; `az resource list`; `az account show` and `list-locations`.

Not yet supported: `az tag`, `az deployment group list`, and data-plane commands such as `az storage blob` and `az keyvault secret`, which follow the public endpoints a resource reports. A command that needs a route GlobalStack does not have fails with `GlobalStackRouteNotImplemented` and names the route.

## `az rest`

You need the Azure CLI. You do not need `az login` or HTTPS.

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
