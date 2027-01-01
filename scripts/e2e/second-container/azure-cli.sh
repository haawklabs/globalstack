#!/bin/sh
# Runs inside the Azure CLI container. The proxy, certificate and identity variables come from "globalstack env --for-container".
set -eu

expect() {
  wanted="$1"; shift
  got="$("$@" --only-show-errors -o tsv)" || { echo "FAIL: $1 $2 $3 exited with an error" >&2; exit 1; }
  got="$(printf '%s' "$got" | tr -d '\r')"
  if [ "$got" != "$wanted" ]; then echo "FAIL: $1 $2 $3 returned an unexpected value" >&2; exit 1; fi
  echo "ok: $1 $2 $3"
}

rg=gsc-az-rg
az config set core.collect_telemetry=false --only-show-errors
version="$(az version --query '"azure-cli"' -o tsv)"
[ -n "$version" ] || { echo "FAIL: no Azure CLI version" >&2; exit 1; }
echo "version: azure-cli $version"
az login --service-principal -u "$AZURE_CLIENT_ID" -p "$AZURE_CLIENT_SECRET" --tenant "$AZURE_TENANT_ID" --only-show-errors -o none
expect AzureCloud az cloud show --query name
expect "GlobalStack Local Subscription" az account show --query name
expect false az group exists -n "$rg"
expect Succeeded az group create -n "$rg" -l eastus --query properties.provisioningState

if [ "${1:-both}" != arm ]; then
  expect rehearsal az group update -n "$rg" --set tags.stage=rehearsal --query tags.stage
  expect rehearsal az group show -n "$rg" --query tags.stage
  expect Succeeded az storage account create -n gscazstore01 -g "$rg" -l eastus --sku Standard_LRS --query provisioningState
  expect true az storage container create -n data --account-name gscazstore01 --auth-mode key --query created
  echo "hello from az" >/tmp/up.txt
  az storage blob upload --account-name gscazstore01 --auth-mode key -c data -n hello.txt -f /tmp/up.txt --only-show-errors --no-progress -o none
  az storage blob download --account-name gscazstore01 --auth-mode key -c data -n hello.txt -f /tmp/down.txt --only-show-errors --no-progress -o none
  [ "$(cat /tmp/down.txt)" = "hello from az" ] || { echo "FAIL: the downloaded blob differs" >&2; exit 1; }
  echo "ok: blob uploaded and downloaded"

  account_id="$(az storage account show -n gscazstore01 -g "$rg" --query id -o tsv)"
  az rest --method put --url "https://management.azure.com$account_id/fileServices/default/shares/content?api-version=2023-01-01" \
    --body '{"properties":{"shareQuota":10}}' --only-show-errors -o none
  file_key="$(az storage account keys list -n gscazstore01 -g "$rg" --query '[0].value' -o tsv)"
  (
    export AZURE_STORAGE_CONNECTION_STRING="DefaultEndpointsProtocol=https;AccountName=gscazstore01;AccountKey=$file_key;FileEndpoint=https://gscazstore01.file.core.windows.net"
    printf '\000file\377\012' >/tmp/file-up.bin
    az storage directory create --share-name content --name Directory --only-show-errors -o none
    az storage file upload --share-name content --path Directory/Bytes.bin --source /tmp/file-up.bin --only-show-errors --no-progress -o none
    expect Bytes.bin az storage file list --share-name content --path Directory --query '[0].name'
    az storage file download --share-name content --path Directory/Bytes.bin --dest /tmp/file-down.bin --only-show-errors --no-progress -o none
    [ "$(sha256sum </tmp/file-up.bin)" = "$(sha256sum </tmp/file-down.bin)" ]
    az storage file delete --share-name content --path Directory/Bytes.bin --only-show-errors -o none
    az storage directory delete --share-name content --name Directory --only-show-errors -o none
  )
  unset file_key
  echo "ok: file uploaded and downloaded"

  expect Succeeded az keyvault create -n gsc-az-kv01 -g "$rg" -l eastus --query properties.provisioningState
  expect db-password az keyvault secret set --vault-name gsc-az-kv01 -n db-password --value s3cret --query name
  expect s3cret az keyvault secret show --vault-name gsc-az-kv01 -n db-password --query value
fi

if [ "${1:-both}" != az ]; then
  expect Succeeded az deployment group create -g "$rg" -n arm-json --template-file /fixtures/template.json --parameters accountName=gscazarm01 --query properties.provisioningState
  expect https://gscazarm01.blob.core.windows.net/ az deployment group show -g "$rg" -n arm-json --query properties.outputs.blobEndpoint.value
  expect initial az storage account show -n gscazarm01 -g "$rg" --query tags.stage
  if az deployment group create -g "$rg" -n invalid --template-file /fixtures/template.json --parameters accountName=gscazarm01 stage=invalid -o none 2>/tmp/invalid.log; then
    echo 'FAIL: invalid stage accepted' >&2
    exit 1
  fi
  grep -qi 'stage' /tmp/invalid.log
  expect initial az storage account show -n gscazarm01 -g "$rg" --query tags.stage
  expect Succeeded az deployment group create -g "$rg" -n arm-json --template-file /fixtures/template.json --parameters accountName=gscazarm01 stage=updated --query properties.provisioningState
  expect updated az storage account show -n gscazarm01 -g "$rg" --query tags.stage
fi

az group delete -n "$rg" --yes --only-show-errors
expect false az group exists -n "$rg"
echo "rehearsal: completed"
