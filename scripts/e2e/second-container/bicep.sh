#!/bin/sh
# Runs inside the Azure CLI container: deploys the template that the standalone Bicep CLI compiled from main.bicep.
set -eu

expect() {
  wanted="$1"; shift
  got="$("$@" --only-show-errors -o tsv | tr -d '\r')"
  if [ "$got" != "$wanted" ]; then echo "FAIL: $* -> '$got', expected '$wanted'" >&2; exit 1; fi
  echo "ok: $*"
}

rg=gsc-bicep-rg
az config set core.collect_telemetry=false --only-show-errors
az login --service-principal -u "$AZURE_CLIENT_ID" -p "$AZURE_CLIENT_SECRET" --tenant "$AZURE_TENANT_ID" --only-show-errors -o none
expect Succeeded az group create -n "$rg" -l eastus --query properties.provisioningState
expect Succeeded az deployment group create -g "$rg" -n bicep --template-file /compiled/main.json --parameters accountName=gscbicep01 --query properties.provisioningState
expect https://gscbicep01.blob.core.windows.net/ az deployment group show -g "$rg" -n bicep --query properties.outputs.blobEndpoint.value
expect StorageV2 az storage account show -n gscbicep01 -g "$rg" --query kind
expect initial az storage account show -n gscbicep01 -g "$rg" --query tags.stage
expect Succeeded az deployment group create -g "$rg" -n bicep --template-file /compiled/main.json --parameters accountName=gscbicep01 stage=updated --query properties.provisioningState
expect updated az storage account show -n gscbicep01 -g "$rg" --query tags.stage
az group delete -n "$rg" --yes --only-show-errors
expect false az group exists -n "$rg"
