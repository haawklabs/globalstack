#!/usr/bin/env bash
# Starts GlobalStack and runs azure-powershell-smoke.ps1 in Microsoft's Azure PowerShell container. Needs node and docker.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
# Below 32768, where Linux starts to hand out ports for outgoing connections.
arm_port="${GS_SMOKE_ARM_PORT:-27710}"
tls_port="${GS_SMOKE_TLS_PORT:-27711}"
image="${GS_POWERSHELL_IMAGE:-mcr.microsoft.com/azure-powershell@sha256:47f0592fc50d74552c8ca01d38c55f5aadd8b59ae023aeae876472ea58de18f2}"
mkdir -p "$work/tls"

cleanup() {
  [ -n "${emulator_pid:-}" ] && kill "$emulator_pid" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

# Azure PowerShell does not accept the default tenant ID of all zeros.
GLOBALSTACK_AZURE_TENANT_ID=22222222-2222-2222-2222-222222222222 GLOBALSTACK_TLS_PORT="$tls_port" GLOBALSTACK_TLS_DIR="$work/tls" GLOBALSTACK_IOTHUB_MQTT_PORT=off \
  node "$root/bin/globalstack.mjs" start --port "$arm_port" --random-ports >"$work/emulator.log" 2>&1 &
emulator_pid=$!
for _ in $(seq 1 60); do
  node "$root/bin/globalstack.mjs" status --endpoint "http://127.0.0.1:$arm_port" >/dev/null 2>&1 && break
  kill -0 "$emulator_pid" 2>/dev/null || { cat "$work/emulator.log"; echo "GlobalStack did not start" >&2; exit 1; }
  sleep 1
done

node "$root/bin/globalstack.mjs" env --tool pwsh --endpoint "http://127.0.0.1:$arm_port" >"$work/setup.ps1"
chmod -R a+rX "$work"
# Resolve the smoke account inside this container even when the runner's DNS
# does not synthesize loopback addresses for subdomains of localhost.
docker run --rm --network host \
  --add-host pssmoke01.blob.localhost:127.0.0.1 \
  --add-host pssmoke01.queue.localhost:127.0.0.1 \
  --add-host pssmoke01.table.localhost:127.0.0.1 \
  -e SSL_CERT_FILE="$work/tls/globalstack-local.crt" -v "$work:$work:ro" -v "$root/scripts/e2e:/smoke:ro" "$image" \
  pwsh -NoLogo -NoProfile -File /smoke/azure-powershell-smoke.ps1 -Setup "$work/setup.ps1"
