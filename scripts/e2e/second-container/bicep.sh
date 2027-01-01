#!/bin/sh
# Runs inside the Azure CLI container: deploys the template that the standalone Bicep CLI compiled from main.bicep.
set -eu
printf "%s\n" "$GSC_BICEP_VERSION" | sed -n 's/^Bicep CLI version \([^ ]*\).*/version: bicep \1/p'

expect() {
  wanted="$1"; shift
  got="$("$@" --only-show-errors -o tsv)" || { echo "FAIL: $1 $2 $3 exited with an error" >&2; exit 1; }
  got="$(printf '%s' "$got" | tr -d '\r')"
  if [ "$got" != "$wanted" ]; then echo "FAIL: $* -> '$got', expected '$wanted'" >&2; exit 1; fi
  echo "ok: $*"
}

rg=gsc-bicep-rg
az config set core.collect_telemetry=false --only-show-errors
version="$(az version --query '"azure-cli"' -o tsv)"
[ -n "$version" ] || { echo "FAIL: no Azure CLI version" >&2; exit 1; }
echo "version: azure-cli $version"
az login --service-principal -u "$AZURE_CLIENT_ID" -p "$AZURE_CLIENT_SECRET" --tenant "$AZURE_TENANT_ID" --only-show-errors -o none
expect Succeeded az group create -n "$rg" -l eastus --query properties.provisioningState
expect Succeeded az deployment group create -g "$rg" -n bicep --template-file /compiled/main.json --parameters accountName=gscbicep01 --query properties.provisioningState
expect https://gscbicep01.blob.core.windows.net/ az deployment group show -g "$rg" -n bicep --query properties.outputs.blobEndpoint.value
expect StorageV2 az storage account show -n gscbicep01 -g "$rg" --query kind
expect initial az storage account show -n gscbicep01 -g "$rg" --query tags.stage
# A refused deployment must leave the account alone, and the next good one must work.
if az deployment group create -g "$rg" -n bicep --template-file /compiled/main.json --parameters accountName=Not_Valid stage=refused --only-show-errors -o none 2>/tmp/refused.log; then
  echo 'FAIL: an invalid account name was accepted' >&2; exit 1
fi
grep -q AccountNameInvalid /tmp/refused.log || { cat /tmp/refused.log >&2; exit 1; }
expect initial az storage account show -n gscbicep01 -g "$rg" --query tags.stage
expect gscbicep01 az resource list -g "$rg" --query "[].name"
expect Succeeded az deployment group create -g "$rg" -n bicep --template-file /compiled/main.json --parameters accountName=gscbicep01 stage=updated --query properties.provisioningState
expect updated az storage account show -n gscbicep01 -g "$rg" --query tags.stage
az group delete -n "$rg" --yes --only-show-errors
expect false az group exists -n "$rg"
echo "rehearsal: completed"
