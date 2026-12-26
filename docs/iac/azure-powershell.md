# Azure PowerShell

Azure PowerShell (the `Az` modules) works against GlobalStack as a registered environment, so cmdlets such as `New-AzResourceGroup` run unchanged.

## Set up

Azure PowerShell needs HTTPS and does not accept a tenant ID of all zeros, which is the GlobalStack default. Start the emulator with the HTTPS listener and another tenant ID:

```bash
GLOBALSTACK_AZURE_TENANT_ID=22222222-2222-2222-2222-222222222222 npx globalstack start --tls
```

PowerShell reads its trusted certificates once, when it starts, so trust the local certificate first:

- Linux and macOS: start PowerShell with `SSL_CERT_FILE` set to the certificate, `SSL_CERT_FILE=~/.globalstack/tls/globalstack-local.crt pwsh`.
- Windows: run `Import-Certificate -FilePath $HOME\.globalstack\tls\globalstack-local.crt -CertStoreLocation Cert:\CurrentUser\Root` once.

Then, inside PowerShell, register the environment and sign in:

```powershell
npx globalstack env --tool pwsh | Out-String | Invoke-Expression
```

`globalstack env --tool pwsh` prints these steps for the running instance:

- `Disable-AzContextAutosave -Scope Process` keeps the sign-in in this PowerShell process. Your saved Azure context is not read or changed.
- `Add-AzEnvironment -Name GlobalStack` points Resource Manager, sign-in, storage and Key Vault at the emulator.
- `Connect-AzAccount -ServicePrincipal -Environment GlobalStack` signs in with the local identity.

## Verified cmdlets

Verified with Az.Accounts 5.5.5, Az.Resources 10.2.3, Az.Storage 9.8.0 and Az.KeyVault 6.6.2 on PowerShell 7.5, with no request leaving the machine. `scripts/e2e/azure-powershell-smoke.sh` runs these in Microsoft's Azure PowerShell container in CI in the merge queue and once a day:

| Area | Cmdlets |
|---|---|
| Account | `Get-AzContext`, `Get-AzSubscription` |
| Resource groups | `New-AzResourceGroup`, `Get-AzResourceGroup`, `Set-AzResourceGroup`, `Remove-AzResourceGroup`, `Get-AzResource` |
| Storage | `Get-AzStorageAccountNameAvailability`, `New-AzStorageAccount`, `Get-AzStorageAccount`, `Get-AzStorageAccountKey`, `Remove-AzStorageAccount`, `New-AzStorageContainer`, `Set-AzStorageBlobContent`, `Get-AzStorageBlob`, `New-AzStorageQueue`, `New-AzStorageTable` |
| Key Vault | `New-AzKeyVault`, `Get-AzKeyVault`, `Remove-AzKeyVault` |

Storage cmdlets that take `-Context` reach the emulator because a storage account reports `https://<account>.<service>.localhost:<port>/` endpoints to Azure PowerShell.

## Limits

- Key Vault secret, key and certificate cmdlets (`Set-AzKeyVaultSecret` and the like) do not work. Azure PowerShell builds the vault address from the vault name and a DNS suffix, and it rejects a suffix that carries a port. Use the Azure CLI or an SDK for vault contents.
- `New-AzResourceGroupDeployment` validates the template first. GlobalStack validates only resource shapes it has captured from Azure and answers `GlobalStackValidationNotImplemented` for others. See [ARM templates](arm-templates.md).
- A cmdlet that needs a route GlobalStack does not have fails with `GlobalStackRouteNotImplemented` or `GlobalStackResourceTypeNotEmulated` and names what is missing.

## Runner platform

The `azure-powershell` platform runs a task through the staged runner pipeline (build, lint, unit tests, deploy, provider lifecycle, integration tests, destroy) in a container built on Microsoft's image for Azure PowerShell. The task supplies `lib/deploy.ps1`; the runner signs in, points the tool at the emulator and records a report for each stage.

```bash
npm run smoke:platform-runners -- --platform=azure-powershell
```

See the [platform lifecycle runbook](../runbooks/PLATFORM-RUNNER-LIFECYCLE.md) for the stages and the reports.
