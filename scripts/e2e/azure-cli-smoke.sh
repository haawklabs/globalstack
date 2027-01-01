#!/usr/bin/env bash
# Runs ordinary Azure CLI commands against a GlobalStack instance registered as a CLI cloud.
# Needs node and az. Everything it writes, including the CLI configuration, stays in a temporary directory.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work="${GS_SMOKE_DIR:-$(mktemp -d)}"
# Below 32768, where Linux starts to hand out ports for outgoing connections.
arm_port="${GS_SMOKE_ARM_PORT:-27700}"
tls_port="${GS_SMOKE_TLS_PORT:-27701}"
mkdir -p "$work/home" "$work/tls"

cleanup() {
  [ -n "${emulator_pid:-}" ] && kill "$emulator_pid" 2>/dev/null || true
  if [ -z "${GS_SMOKE_DIR:-}" ]; then rm -rf "$work"; fi
}
trap cleanup EXIT

GLOBALSTACK_TLS_PORT="$tls_port" GLOBALSTACK_TLS_DIR="$work/tls" GLOBALSTACK_IOTHUB_MQTT_PORT=off \
  node "$root/bin/globalstack.mjs" start --port "$arm_port" --random-ports >"$work/emulator.log" 2>&1 &
emulator_pid=$!
for _ in $(seq 1 60); do
  node "$root/bin/globalstack.mjs" status --endpoint "http://127.0.0.1:$arm_port" >/dev/null 2>&1 && break
  kill -0 "$emulator_pid" 2>/dev/null || { cat "$work/emulator.log"; echo "GlobalStack did not start" >&2; exit 1; }
  sleep 1
done

export HOME="$work/home"
eval "$(node "$root/bin/globalstack.mjs" env --tool az --endpoint "http://127.0.0.1:$arm_port")"

expect() {
  local wanted="$1"; shift
  local got
  got="$("$@" --only-show-errors -o tsv | tr -d '\r')"
  if [ "$got" != "$wanted" ]; then echo "FAIL: $* -> '$got', expected '$wanted'" >&2; exit 1; fi
  echo "ok: $*"
}

rg=cli-smoke-rg
expect GlobalStack az cloud show --query name
expect "GlobalStack Local Subscription" az account show --query name
expect Succeeded az group create -n "$rg" -l eastus --query properties.provisioningState
expect "$rg" az group list --query "[?name=='$rg'].name"
expect dev az tag create --resource-id "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/$rg" --tags env=dev --query properties.tags.env
expect 0 az deployment group list -g "$rg" --query "length(@)"

cat >"$work/template.json" <<'JSON'
{
  "$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
  "contentVersion": "1.0.0.0",
  "parameters": { "accountName": { "type": "string" } },
  "resources": [
    { "type": "Microsoft.Storage/storageAccounts", "apiVersion": "2023-05-01", "name": "[parameters('accountName')]", "location": "[resourceGroup().location]",
      "kind": "StorageV2", "sku": { "name": "Standard_LRS" }, "tags": { "stage": "dev" } }
  ],
  "outputs": { "blobEndpoint": { "type": "string", "value": "[reference(parameters('accountName')).primaryEndpoints.blob]" } }
}
JSON
what_if=(az deployment group what-if -g "$rg" -n smoke --parameters accountName=clismokedep01)
account_id="/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/$rg/providers/Microsoft.Storage/storageAccounts/clismokedep01"
expect Create "${what_if[@]}" --template-file "$work/template.json" --no-pretty-print --query "changes[?resourceId=='$account_id'].changeType"
expect 0 az deployment group list -g "$rg" --query "length(@)"
expect Succeeded az deployment group validate -g "$rg" --template-file "$work/template.json" --parameters accountName=clismokedep01 --query properties.provisioningState
expect Succeeded az deployment group create -g "$rg" -n smoke --template-file "$work/template.json" --parameters accountName=clismokedep01 --query properties.provisioningState
expect true az deployment group show -g "$rg" -n smoke --query "ends_with(properties.outputResources[0].id, '/storageAccounts/clismokedep01')"
expect 1 az deployment group list -g "$rg" --query "length(@)"
expect NoChange "${what_if[@]}" --template-file "$work/template.json" --no-pretty-print --query "changes[?resourceId=='$account_id'].changeType"
sed 's/"stage": "dev"/"stage": "test"/' "$work/template.json" > "$work/template-modified.json"
"${what_if[@]}" --template-file "$work/template-modified.json" --no-pretty-print --only-show-errors -o json > "$work/preview.json"
node --input-type=module - "$work/preview.json" "$account_id" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const [, , file, id] = process.argv;
const change = JSON.parse(readFileSync(file, 'utf8')).changes.find(item => item.resourceId === id);
assert.equal(change.changeType, 'Modify');
assert.equal(change.before.tags.stage, 'dev');
assert.equal(change.after.tags.stage, 'test');
// The CLI prints the field `children` of its own model, also when it is absent.
assert.deepEqual(change.delta, [{ path: 'tags.stage', propertyChangeType: 'Modify', before: 'dev', after: 'test', children: null }]);
JS
if "${what_if[@]}" --template-file "$work/template.json" --mode Complete > "$work/complete.out" 2> "$work/complete.err"; then
  echo "Complete what-if unexpectedly succeeded" >&2
  exit 1
fi
grep -q 'Use Incremental mode' "$work/complete.out" "$work/complete.err"
if grep -Eqi 'Traceback|already consumed' "$work/complete.out" "$work/complete.err"; then
  cat "$work/complete.out" "$work/complete.err" >&2
  exit 1
fi

cat > "$work/function.json" <<'JSON'
{
  "$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
  "contentVersion": "1.0.0.0",
  "resources": [
    { "type": "Microsoft.Web/serverfarms", "apiVersion": "2023-12-01", "name": "smoke-consumption",
      "location": "[resourceGroup().location]", "sku": { "name": "Y1", "tier": "Dynamic" } },
    { "type": "Microsoft.Web/sites", "apiVersion": "2023-12-01", "name": "smoke-functions",
      "location": "[resourceGroup().location]", "kind": "functionapp",
      "dependsOn": ["[resourceId('Microsoft.Web/serverfarms', 'smoke-consumption')]"],
      "properties": { "serverFarmId": "[resourceId('Microsoft.Web/serverfarms', 'smoke-consumption')]" } }
  ]
}
JSON
expect Succeeded az deployment group create -g "$rg" -n hosting --template-file "$work/function.json" --query properties.provisioningState

expect true az storage account check-name -n clismoke01 --query nameAvailable
expect Succeeded az storage account create -n clismoke01 -g "$rg" -l eastus --sku Standard_LRS --query provisioningState
expect false az storage account check-name -n clismoke01 --query nameAvailable
expect key1 az storage account keys list -n clismoke01 -g "$rg" --query "[0].keyName"
expect true az storage container create -n data --account-name clismoke01 --auth-mode key --query created
az storage blob upload --account-name clismoke01 --auth-mode key -c data -n hello.txt --data hello --only-show-errors --no-progress -o none
expect hello.txt az storage blob list --account-name clismoke01 --auth-mode key -c data --query "[].name"

expect Succeeded az keyvault create -n cli-smoke-kv01 -g "$rg" -l eastus --query properties.provisioningState
expect cli-smoke-kv01 az keyvault show -n cli-smoke-kv01 --query name
expect db-password az keyvault secret set --vault-name cli-smoke-kv01 -n db-password --value s3cret --query name
expect s3cret az keyvault secret show --vault-name cli-smoke-kv01 -n db-password --query value

expect cli-smoke-plan az appservice plan create -n cli-smoke-plan -g "$rg" --sku B1 --is-linux --query name
expect cli-smoke-web01 az webapp create -n cli-smoke-web01 -g "$rg" -p cli-smoke-plan --runtime "NODE:24-lts" --query name
az webapp config appsettings set -n cli-smoke-web01 -g "$rg" --settings GREETING=hello --only-show-errors -o none
expect hello az webapp config appsettings list -n cli-smoke-web01 -g "$rg" --query "[?name=='GREETING'].value"
expect Running az webapp show -n cli-smoke-web01 -g "$rg" --query state
expect cli-smoke-func01 az functionapp create -n cli-smoke-func01 -g "$rg" --storage-account clismoke01 --consumption-plan-location eastus \
  --runtime node --functions-version 4 --os-type Linux --disable-app-insights --query name
expect Dynamic az functionapp show -n cli-smoke-func01 -g "$rg" --query sku

expect cli-smoke-sb01 az servicebus namespace create -n cli-smoke-sb01 -g "$rg" -l eastus --sku Standard --query name
expect jobs az servicebus queue create -n jobs --namespace-name cli-smoke-sb01 -g "$rg" --query name
expect events az servicebus topic create -n events --namespace-name cli-smoke-sb01 -g "$rg" --query name
expect audit az servicebus topic subscription create -n audit --topic-name events --namespace-name cli-smoke-sb01 -g "$rg" --query name
rule=(az servicebus topic subscription rule)
scope=(--subscription-name audit --topic-name events --namespace-name cli-smoke-sb01 -g "$rg")
expect '$Default' "${rule[@]}" list "${scope[@]}" --query '[0].name'
expect byid "${rule[@]}" create "${scope[@]}" -n byid --filter-type CorrelationFilter --correlation-id c1 --query name
expect byid "${rule[@]}" update "${scope[@]}" -n byid --filter-type CorrelationFilter --correlation-id c2 --query name
expect c2 "${rule[@]}" show "${scope[@]}" -n byid --query correlationFilter.correlationId
"${rule[@]}" delete "${scope[@]}" -n byid
expect all "${rule[@]}" create "${scope[@]}" -n all --filter-type SqlFilter --filter-sql-expression '1=1' --query name
expect RootManageSharedAccessKey az servicebus namespace authorization-rule keys list -n RootManageSharedAccessKey --namespace-name cli-smoke-sb01 -g "$rg" --query keyName

expect 10 az resource list -g "$rg" --query "length(@)"
az group delete -n "$rg" --yes --only-show-errors
expect false az group exists -n "$rg"
echo "Azure CLI smoke passed."
