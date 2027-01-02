#!/bin/sh
set -eu
case "$1" in terraform|tofu) tool=$1 ;; *) exit 2 ;; esac
export TF_VAR_subscription="$ARM_SUBSCRIPTION_ID"
group="$GLOBALSTACK_ENDPOINT/subscriptions/$ARM_SUBSCRIPTION_ID/resourceGroups/gs-azapi"
auth='Authorization: Bearer globalstack-local-token'
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
cp "${2:-/fixtures}/azapi/main.tf" .
"$tool" init -no-color -input=false
"$tool" version -json >versions.json
python3 -c 'import json, sys
v = json.load(open("versions.json"))
print("version:", sys.argv[1], v.get("tofu_version") or v["terraform_version"])
for name, version in v["provider_selections"].items():
    print("version:", name.rsplit("/", 1)[-1], version)' "$tool"
"$tool" apply -auto-approve -no-color
"$tool" plan -no-color -detailed-exitcode
read_tag() {
  curl -fsS -H "$auth" "$group?api-version=2022-09-01" | python3 -c 'import json,sys; print(json.load(sys.stdin)["tags"]["stage"])'
}
test "$(read_tag)" = managed
if [ "${3:-}" = host ]; then
  cp "$2/azapi/host.tf" .
  "$tool" apply -auto-approve -no-color
  account="$group/providers/Microsoft.Storage/storageAccounts/gsazapihoststore?api-version=2023-05-01"
  network="$group/providers/Microsoft.Network/virtualNetworks/gs-azapi-host-net?api-version=2023-09-01"
  for url in "$account" "$network"; do curl -fsS -o /dev/null -H "$auth" "$url"; done
  "$tool" plan -no-color -detailed-exitcode
  "$tool" apply -auto-approve -no-color
  sed -i 's/stage = "managed"/stage = "updated"/' main.tf
  "$tool" apply -auto-approve -no-color
  test "$(read_tag)" = updated
  sed -i 's/stage = "updated"/stage = "managed"/' main.tf
fi
# Exercise the service-side version check, bypassing only the provider's local schema check.
cat >version.tf <<'TF'
resource "azapi_resource" "account" {
  type                      = "Microsoft.Storage/storageAccounts@2001-01-01"
  name                      = "gsazapiversion01"
  parent_id                 = azapi_resource.group.id
  location                  = "eastus"
  schema_validation_enabled = false
  body = {
    kind = "StorageV2"
    sku  = { name = "Standard_LRS" }
  }
}
TF
if "$tool" apply -auto-approve -no-color >invalid.log 2>&1; then
  echo 'Unsupported storage API version succeeded' >&2
  exit 1
fi
grep -q NoRegisteredProviderFound invalid.log || { echo 'Unexpected error for unsupported version' >&2; exit 1; }
sed -i 's/2001-01-01/2023-05-01/' version.tf
"$tool" apply -auto-approve -no-color
curl -fsS -H "$auth" "$group/providers/Microsoft.Storage/storageAccounts/gsazapiversion01?api-version=2023-05-01" | python3 -c 'import json,sys; assert json.load(sys.stdin)["sku"]["name"]=="Standard_LRS"'
curl -fsS -o /dev/null -H "$auth" -H 'Content-Type: application/json' -X PATCH -d '{"tags":{"stage":"drift"}}' "$group?api-version=2022-09-01"
test "$(read_tag)" = drift
code=0
"$tool" plan -out=repair -detailed-exitcode -no-color || code=$?
test "$code" = 2
"$tool" apply -no-color repair
test "$(read_tag)" = managed
"$tool" plan -no-color -detailed-exitcode
"$tool" destroy -no-color -auto-approve
test "$(curl -sS -o /dev/null -w '%{http_code}' -H "$auth" "$group?api-version=2022-09-01")" = 404
if [ "${3:-}" = host ]; then
  for url in "$account" "$network" "$group/providers/Microsoft.Storage/storageAccounts/gsazapiversion01?api-version=2023-05-01"; do
    test "$(curl -sS -o /dev/null -w '%{http_code}' -H "$auth" "$url")" = 404
  done
fi
echo "ok: $tool repaired tag drift and removed the group"
echo "rehearsal: completed"
