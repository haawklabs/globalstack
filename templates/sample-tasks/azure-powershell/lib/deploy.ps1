$ErrorActionPreference = 'Stop'

$location = if ($env:AZURE_LOCATION) { $env:AZURE_LOCATION } else { 'eastus' }
$resourceGroup = if ($env:GLOBALSTACK_RESOURCE_GROUP_NAME) { $env:GLOBALSTACK_RESOURCE_GROUP_NAME } else { 'rg-gs-powershell' }
$storageAccount = if ($env:GLOBALSTACK_STORAGE_ACCOUNT_NAME) { $env:GLOBALSTACK_STORAGE_ACCOUNT_NAME } else { 'gspowershell001' }

New-AzResourceGroup -Name $resourceGroup -Location $location -Tag @{ purpose = 'globalstack-platform-runner-smoke' } -Force | Out-Null

$account = Get-AzStorageAccount -ResourceGroupName $resourceGroup -Name $storageAccount -ErrorAction SilentlyContinue
if (-not $account) {
  $account = New-AzStorageAccount -ResourceGroupName $resourceGroup -Name $storageAccount -Location $location -SkuName Standard_LRS -Kind StorageV2 `
    -MinimumTlsVersion TLS1_2 -AllowBlobPublicAccess $false
}

if ($env:AZURE_DEPLOYMENT_OUTPUTS_PATH) {
  @{
    resourceGroupName = @{ type = 'string'; value = $resourceGroup }
    storageAccountName = @{ type = 'string'; value = $account.StorageAccountName }
  } | ConvertTo-Json -Depth 4 | Set-Content -Path $env:AZURE_DEPLOYMENT_OUTPUTS_PATH
}
