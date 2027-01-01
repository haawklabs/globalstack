#!/usr/bin/env bash
# PowerShell needs the custom loopback environment and a nonzero tenant.
# Share only the emulator's network namespace. Neither container has egress.
set -euo pipefail
cd "$(dirname "$0")/../../.."
image=${GS_POWERSHELL_IMAGE:-$(jq -er .images.ps scripts/e2e/second-container/clients.lock.json)}
work=$(mktemp -d)
name=gsc-pwsh-$$
cleanup() {
  docker rm -f "$name-client" "$name" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
docker run --pull never -d --name "$name" --network none \
  --add-host pssmoke01.blob.localhost:127.0.0.1 \
  --add-host pssmoke01.queue.localhost:127.0.0.1 \
  --add-host pssmoke01.table.localhost:127.0.0.1 \
  -e GLOBALSTACK_AZURE_TENANT_ID=22222222-2222-2222-2222-222222222222 \
  -e GLOBALSTACK_TLS_PORT=4771 -e GLOBALSTACK_TLS_DIR=/tmp/tls "${GSC_EMULATOR_IMAGE:?Set the prepared emulator image}" >/dev/null
for attempt in $(seq 30); do
  if docker exec "$name" node -e "fetch('http://127.0.0.1:4770/_globalstack/health').then(r=>process.exit(r.ok?0:1))" 2>/dev/null; then
    break
  fi
  if [ "$attempt" = 30 ]; then echo 'Emulator unavailable' >&2; exit 1; fi
  sleep 1
done
docker exec "$name" node --input-type=module -e "
  import { main } from './apps/emulator/cli.mjs';
  process.exitCode = await main(['env', '--tool', 'pwsh', '--endpoint', 'http://127.0.0.1:4770']);
" >"$work/setup.ps1"
docker cp "$name:/tmp/tls/globalstack-local.crt" "$work/ca.crt"
timeout 300 docker run --pull never --rm --name "$name-client" --memory 2g --cpus 2 --pids-limit 512 --network container:"$name" -e SSL_CERT_FILE=/work/ca.crt \
  -v "$work:/work:ro" -v "$PWD/scripts/e2e/azure-powershell-smoke.ps1:/smoke.ps1:ro" \
  "$image" pwsh -NoLogo -NoProfile -File /smoke.ps1 -Setup /work/setup.ps1
