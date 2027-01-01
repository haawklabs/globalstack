#!/usr/bin/env bash
# Starts GlobalStack with its proxy for Azure hostnames and runs azd up and azd down on scripts/e2e/azd-sample
# in Microsoft's Azure Developer CLI container. Needs node and docker. azd downloads the Bicep CLI from Microsoft on first use.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
# Below 32768, where Linux starts to hand out ports for outgoing connections.
arm_port="${GS_SMOKE_ARM_PORT:-27720}"
tls_port="${GS_SMOKE_TLS_PORT:-27721}"
image="${GS_AZD_IMAGE:-mcr.microsoft.com/azure-dev-cli-apps@sha256:8371cc00ddefe7ea5e36dd0a7b1fcc128bdfc302a5435e6cd7daf3e3f6d0bb35}"
mkdir -p "$work/tls" "$work/home"
cp -r "$root/scripts/e2e/azd-sample" "$work/app"

cleanup() {
  [ -n "${emulator_pid:-}" ] && kill "$emulator_pid" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

GLOBALSTACK_AZURE_PROXY=on GLOBALSTACK_TLS_PORT="$tls_port" GLOBALSTACK_TLS_DIR="$work/tls" GLOBALSTACK_IOTHUB_MQTT_PORT=off \
  node "$root/bin/globalstack.mjs" start --port "$arm_port" --random-ports >"$work/emulator.log" 2>&1 &
emulator_pid=$!
for _ in $(seq 1 60); do
  node "$root/bin/globalstack.mjs" status --endpoint "http://127.0.0.1:$arm_port" >/dev/null 2>&1 && break
  kill -0 "$emulator_pid" 2>/dev/null || { cat "$work/emulator.log"; echo "GlobalStack did not start" >&2; exit 1; }
  sleep 1
done

arm() { curl --fail --silent --show-error -H 'authorization: Bearer globalstack-local-token' "http://127.0.0.1:$arm_port$1"; }
group=/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-smoke

{
  HOME="$work/home" node "$root/bin/globalstack.mjs" env --tool azd --endpoint "http://127.0.0.1:$arm_port"
  echo 'set -euo pipefail'
  echo 'cd "$1"'
  echo 'azd env new smoke --subscription "$AZURE_SUBSCRIPTION_ID" --location eastus --no-prompt'
  echo 'azd up --no-prompt'
  echo 'test -n "$(azd env get-value AZURE_STORAGE_ACCOUNT)"'
} >"$work/up.sh"
azd() {
  docker run --rm --network host --user "$(id -u):$(id -g)" -e HOME="$work/home" -e AZD_SKIP_UPDATE_CHECK=1 -e AZURE_DEV_COLLECT_TELEMETRY=no \
    -v "$work:$work" "$image" bash "$@"
}
azd "$work/up.sh" "$work/app"
arm "$group/resources?api-version=2022-09-01" | grep -q '"type": *"Microsoft.Storage/storageAccounts"' || { echo "FAIL: azd up created no storage account" >&2; exit 1; }
echo "ok: azd up created the resource group and its storage account"

sed -e '/^azd env new/d' -e 's/^azd up --no-prompt$/azd down --force --purge --no-prompt/' -e '/^test -n/d' "$work/up.sh" >"$work/down.sh"
azd "$work/down.sh" "$work/app"
if arm "$group?api-version=2022-09-01" >/dev/null 2>&1; then echo "FAIL: azd down left the resource group" >&2; exit 1; fi
echo "ok: azd down removed the resource group"
echo "azd smoke passed."
