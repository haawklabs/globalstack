# Runs ordinary Azure PowerShell cmdlets against GlobalStack. The caller dot-sources the output of "globalstack env --tool pwsh" first.
param([Parameter(Mandatory)][string]$Setup)
$ErrorActionPreference = 'Stop'
'rehearsal: started'
. $Setup

function Expect($wanted, $name, [scriptblock]$block) {
  $got = [string](& $block)
  if ($got -ne [string]$wanted) { throw "FAIL: $name -> '$got', expected '$wanted'" }
  "ok: $name"
}

$rg = 'ps-smoke-rg'
Expect 'GlobalStack' 'Get-AzContext' { (Get-AzContext).Environment.Name }
Expect 'GlobalStack Local Subscription' 'Get-AzSubscription' { (Get-AzSubscription).Name }
Expect 'Succeeded' 'New-AzResourceGroup' { (New-AzResourceGroup -Name $rg -Location eastus -Tag @{ env = 'dev' } -Force).ProvisioningState }
Expect 'test' 'Set-AzResourceGroup' { (Set-AzResourceGroup -Name $rg -Tag @{ env = 'test' }).Tags.env }
Expect 'test' 'Read back updated group' { (Get-AzResourceGroup -Name $rg).Tags.env }
Expect 'False' 'Missing account is not listed' { [bool](Get-AzStorageAccount -ResourceGroupName $rg) }

Expect 'True' 'Get-AzStorageAccountNameAvailability' { (Get-AzStorageAccountNameAvailability -Name pssmoke01).NameAvailable }
Expect 'Succeeded' 'New-AzStorageAccount' { (New-AzStorageAccount -ResourceGroupName $rg -Name pssmoke01 -Location eastus -SkuName Standard_LRS -Kind StorageV2).ProvisioningState }
Expect 'key1' 'Get-AzStorageAccountKey' { (Get-AzStorageAccountKey -ResourceGroupName $rg -Name pssmoke01)[0].KeyName }
$context = (Get-AzStorageAccount -ResourceGroupName $rg -Name pssmoke01).Context
Expect 'data' 'New-AzStorageContainer' { (New-AzStorageContainer -Name data -Context $context).Name }
$file = Join-Path ([IO.Path]::GetTempPath()) 'globalstack-smoke.txt'
Set-Content -Path $file -Value hello
Expect 'hello.txt' 'Set-AzStorageBlobContent' { (Set-AzStorageBlobContent -File $file -Container data -Blob hello.txt -Context $context -Force).Name }
Expect 'hello.txt' 'Get-AzStorageBlob' { (Get-AzStorageBlob -Container data -Context $context).Name }
Expect 'jobs' 'New-AzStorageQueue' { (New-AzStorageQueue -Name jobs -Context $context).Name }
Expect 'items' 'New-AzStorageTable' { (New-AzStorageTable -Name items -Context $context).Name }

Expect 'ps-smoke-kv01' 'New-AzKeyVault' { (New-AzKeyVault -Name ps-smoke-kv01 -ResourceGroupName $rg -Location eastus -WarningAction SilentlyContinue).VaultName }
Expect 'ps-smoke-kv01' 'Get-AzKeyVault' { (Get-AzKeyVault -ResourceGroupName $rg).VaultName }
Expect 'ps-smoke-kv01,pssmoke01' 'Get-AzResource' { ((Get-AzResource -ResourceGroupName $rg).Name | Sort-Object) -join ',' }
Remove-AzKeyVault -VaultName ps-smoke-kv01 -ResourceGroupName $rg -Force
Expect 'pssmoke01' 'Get-AzResource after Remove-AzKeyVault' { (Get-AzResource -ResourceGroupName $rg).Name }
Expect 'True' 'Remove-AzResourceGroup' { Remove-AzResourceGroup -Name $rg -Force }
Expect '0' 'Get-AzResourceGroup' { @(Get-AzResourceGroup | Where-Object ResourceGroupName -eq $rg).Count }
Get-Module Az.Accounts, Az.Resources, Az.Storage, Az.KeyVault | ForEach-Object { "version: $($_.Name) $($_.Version)" }
'rehearsal: completed'
'Azure PowerShell smoke passed.'
