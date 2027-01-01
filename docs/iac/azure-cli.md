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
- `REQUESTS_CA_BUNDLE` is set to `globalstack-proxy-roots.crt`: the local certificate plus the public roots Node.js ships. The CLI then trusts GlobalStack and can still download Bicep and extensions.
- `az cloud register --name GlobalStack --endpoint-resource-manager https://localhost:4771` reads the other endpoints from the emulator.
- `az config set core.instance_discovery=false` stops the sign-in from asking Microsoft about the local authority.
- `az login --service-principal` signs in with the local identity.

Then use the CLI as usual:

```bash
az group create --name rg-example --location eastus
```

Azure CLI 2.92.0 worked with the commands below and with commands in `az network`, `az cosmosdb` and `az acr`. Coverage varies by command. If a route is missing, GlobalStack returns HTTP 501. Example error codes include `GlobalStackRouteNotImplemented` and `GlobalStackResourceTypeNotEmulated`.

| Area | Commands |
|---|---|
| Account | `az cloud show`, `az account show`, `az account list-locations` |
| Resource groups | `az group create`, `list`, `show`, `exists`, `update`, `delete`; `az resource list`; `az tag create`, `az tag update` |
| Deployments | `az deployment group create` and `az deployment group what-if` with Bicep files or JSON templates. The CLI downloads Bicep if needed and compiles the file locally. `validate`, `show` and `list` work with JSON deployments. Use `--mode Incremental` for local what-if and `--no-pretty-print -o json` to inspect the changes and property deltas. |
| Storage | `az storage account check-name`, `create`, `show`, `list`, `update`, `keys list`, `show-connection-string`, `delete`; `az storage container create`; `az storage container-rm create`; `az storage blob upload`, `list` |
| Key Vault | `az keyvault create`, `show`, `list`, `delete`, `purge`, `list-deleted`; `az keyvault secret set`, `show`, `list`, `delete` |
| App Service | `az appservice plan create`, `list`, `delete`; `az webapp create`, `show`, `list`, `delete`, `list-runtimes`; `az webapp config appsettings set`, `list` |
| Functions | `az functionapp create` on a consumption plan, `show`, `list`, `delete`; `az functionapp config appsettings list` |
| Service Bus | `az servicebus namespace create`, `show`, `delete`; `namespace authorization-rule list`, `keys list`; `queue create`, `list`; `topic create`; `topic subscription create` |

How the data-plane commands reach the emulator: for the Azure CLI, a storage account reports `https://<account>.<service>.localhost:<port>/` endpoints and a vault reports `https://<vault>.vault.localhost:<port>/`, both served by the HTTPS listener. `az storage` commands need `--auth-mode key`.

Notes:

- Dedicated plans support `az appservice plan update --number-of-workers` for capacities from 1 to 30. The CLI smoke test does not cover this update.
- Pass `--disable-app-insights` to `az functionapp create`. Without it the CLI downloads a region list from Microsoft before it creates the app.
- Function Apps created without a plan share a Consumption plan in the same resource group and region. For example, North Europe uses `NorthEuropePlan` for Windows and `NorthEuropeLinuxDynamicPlan` for Linux. Deleting the last app leaves the plan in place locally. Azure removes the Linux plan with it.
- `az webapp list-runtimes` and the runtime checks in `az webapp create` read the stack catalog Azure published on 2026-12-09.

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
