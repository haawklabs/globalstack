#!/usr/bin/env bash
# Runs unmodified Azure clients in a second container against GlobalStack on a Docker network without egress.
# Each client gets only the variables of "globalstack env --for-container" and the emulator's certificate; TLS verification stays on.
# Needs docker. Never pulls a client image: a client whose image or offline files are missing is reported as SKIP.
# The emulator image is built from this checkout unless GSC_EMULATOR_IMAGE names one, and that build may fetch its base image and packages.
#   GSC_TF_MIRROR   directory with bin/terraform and providers/ (see docs/iac/terraform-offline.md)
#   GSC_PY_WHEELS   directory with wheels of azure-identity, azure-mgmt-resource and azure-storage-blob
# Pass --client followed by docker run arguments to run just one prepared client image. With GSC_PROVE set to resource
# names, such a run also has to prove their lifecycles from the emulator's record of requests, which the client cannot reach.
# The harness supplies a private network, synthetic credentials and the public CA.
set -uo pipefail
if [ "${1:-}" != --bicep ] && [ "$#" -gt 0 ] && { [ "$1" != --client ] || [ "$#" -lt 2 ]; }; then
  echo 'Usage: second-container-clients.sh [--client <docker run arguments>]' >&2
  exit 2
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
fixtures="$root/scripts/e2e/second-container"
source "$fixtures/isolation.sh"
run="gsc-$$"
network="$run-net"
emulator="$run-emulator"
emulator_image="${GSC_EMULATOR_IMAGE:-}"
az_image="${GSC_AZ_IMAGE:-mcr.microsoft.com/azure-cli:2.92.0}"
python_image="${GSC_PYTHON_IMAGE:-python:3.12-bookworm}"
bicep_image="${GSC_BICEP_IMAGE:-ghcr.io/haawklabs/globalstack/bicep:0.48.1}"
tf_mirror="${GSC_TF_MIRROR:-}"
py_wheels="${GSC_PY_WHEELS:-}"
work="$(mktemp -d)" || exit 1
built_image=""
started=$SECONDS
rows=()
failed=0

cleanup() {
  docker ps -aq --filter "name=^$run-" | xargs -r docker rm -f >/dev/null 2>&1
  docker network rm "$network" >/dev/null 2>&1
  [ -n "$built_image" ] && docker image rm "$built_image" >/dev/null 2>&1
  rm -rf "$work"
}
trap cleanup EXIT

have_image() { docker image inspect "$1" >/dev/null 2>&1; }
record() { rows+=("$1|$2|$3|$4"); [ "$2" = FAIL ] && failed=1; printf '%s: %s (%ss) %s\n' "$1" "$2" "$3" "$4"; }

# client <row name> <container suffix> <docker run arguments...>: PASS when the container exits 0.
client() {
  local name="$1" suffix="$2" begin=$SECONDS result=PASS versions; shift 2
  timeout 900 docker run --rm --pull never --name "$run-$suffix" --network "$network" --env-file "$work/client.env" "$@" >"$work/$suffix.log" 2>&1 || result=FAIL
  versions="$(sed -n 's/^version: //p' "$work/$suffix.log" | paste -sd, | sed 's/,/, /g')"
  if [ "$result" = FAIL ]; then
    sed 's/^/    /' "$work/$suffix.log" | tail -40
    versions="${versions:+$versions, }see the output above"
  fi
  record "$name" "$result" $((SECONDS - begin)) "$versions"
}
fetch_certificate='curl -fsS "$GLOBALSTACK_ENDPOINT/_globalstack/tls/certificate" -o "$SSL_CERT_FILE"'

if [ -z "$emulator_image" ]; then
  emulator_image="$run-emulator:local"
  docker build --quiet -t "$emulator_image" -f "$root/templates/emulator/Dockerfile" "$root" >/dev/null || { echo "The emulator image did not build." >&2; exit 1; }
  built_image="$emulator_image"
fi

docker network create --internal --opt com.docker.network.bridge.gateway_mode_ipv4=isolated "$network" >/dev/null || exit 1
# The record is the grader interface's. It listens on the emulator's own loopback, and the token never enters a client.
grader=()
if [ -n "${GSC_PROVE:-}" ]; then
  GLOBALSTACK_GRADER_TOKEN=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
  export GLOBALSTACK_GRADER_TOKEN
  grader=(--env GLOBALSTACK_GRADER_TOKEN --env GLOBALSTACK_GRADER_PORT=10020)
fi
docker run --detach --pull never --name "$emulator" --network "$network" --network-alias globalstack "${grader[@]}" \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,nodev,size=16m --cap-drop ALL --security-opt no-new-privileges \
  --memory 512m --memory-swap 512m --cpus 1 --pids-limit 256 \
  --env GLOBALSTACK_ALLOWED_HOSTS=globalstack --env GLOBALSTACK_TLS_PORT=4771 --env GLOBALSTACK_TLS_DIR=/tmp/globalstack-tls \
  --env GLOBALSTACK_AZURE_PROXY=strict --env GLOBALSTACK_OUTBOUND=deny "$emulator_image" >/dev/null || exit 1
healthy=""
for _ in $(seq 1 60); do
  if docker exec "$emulator" node -e "fetch('http://127.0.0.1:4770/_globalstack/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then healthy=1; break; fi
  sleep 1
done
[ -n "$healthy" ] || { docker logs "$emulator" 2>&1 | tail -20; echo "GlobalStack did not start." >&2; exit 1; }

# The documented client setup, turned into a file for docker run --env-file.
docker exec "$emulator" node --input-type=module -e \
  "import { main } from './apps/emulator/cli.mjs'; process.exitCode = await main(['env', '--for-container', 'globalstack']);" \
  | sed -n "s/^export \([A-Z_]*\)='\(.*\)'$/\1=\2/p" >"$work/client.env"
grep -q '^HTTPS_PROXY=http://globalstack:4770$' "$work/client.env" || { echo "globalstack env --for-container printed no proxy setting." >&2; exit 1; }

docker exec "$emulator" node -e "
  fetch('http://127.0.0.1:4770/_globalstack/tls/certificate').then(async response => {
    if (!response.ok) throw Error('Certificate unavailable');
    process.stdout.write(await response.text());
  })" >"$work/ca.crt" || exit 1
grep -q 'BEGIN CERTIFICATE' "$work/ca.crt" || exit 1
chmod 644 "$work/ca.crt"

# No client runs unless the isolation holds.
require_isolated_network "$network" && require_only_network "$emulator" "$network" && require_members "$network" "$emulator" || exit 1
# probe <network> <probe.mjs and docker run arguments>
probe() {
  docker run --rm --pull never --name "$run-probe" --network "$1" --env-file "$work/client.env" \
    -v "$work/ca.crt:/tmp/globalstack-ca.crt:ro" -v "$fixtures/probe.mjs:/probe.mjs:ro" "${@:2}"
}
probe "$network" "$emulator_image" node /probe.mjs || exit 1
# A remote caller is refused in every proxy mode; only a loopback caller shows that the mode is strict.
probe "container:$emulator" -e HTTPS_PROXY=http://127.0.0.1:4770 "$emulator_image" node /probe.mjs proxy || exit 1

compile_bicep() {
  mkdir -p "$work/compiled" || return
  local version
  local compiler=("$bicep_image")
  if [ "$#" -eq 1 ]; then
    [ -x "$1" ] || return 1
    compiler=(--user 65534:65534 -v "$1:/compiler:ro" -e HOME=/tmp -e DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1
      -e DOTNET_BUNDLE_EXTRACT_BASE_DIR=/tmp/bicep "$bicep_image" /compiler)
  fi
  timeout 60 docker run --rm --pull never --name "$run-bicep-build" --network none \
    -v "$fixtures:/w:ro" "${compiler[@]}" build /w/main.bicep --stdout >"$work/compiled/main.json" || return
  version=$(timeout 60 docker run --rm --pull never --name "$run-bicep-version" --network none "${compiler[@]}" --version) || return
  version=$(sed -nE 's/^Bicep CLI version ([0-9]+\.[0-9]+\.[0-9]+)( \([[:alnum:]]+\))?\r?$/\1/p' <<<"$version") || return
  [[ -n $version && $version != *$'\n'* ]] || return 1
  bicep_args=(-e "GSC_BICEP_VERSION=$version" -v "$fixtures:/fixtures:ro" -v "$work/compiled:/compiled:ro" "$az_image")
}
if [ "${1:-}" = --bicep ]; then
  compile_bicep "${2:?Missing prepared Bicep binary}" || exit 1
  set -- --client "${bicep_args[@]}" sh /fixtures/bicep.sh
fi

if [ "${1:-}" = --client ]; then
  shift
  docker create --rm --pull never --memory 2g --cpus 2 --pids-limit 512 --name "$run-client" --network "$network" \
    --env-file "$work/client.env" -v "$work/ca.crt:/tmp/globalstack-ca.crt:ro" "$@" >/dev/null || exit 1
  require_only_network "$run-client" "$network" && require_members "$network" "$emulator" "$run-client" || exit 1
  grader_record() { docker exec -i "$emulator" node --input-type=module - "$1" <"$fixtures/record.mjs"; }
  [ -z "${GSC_PROVE:-}" ] || chain=$(grader_record chain) || exit 1
  timeout 900 docker start --attach "$run-client" || exit
  [ -n "${GSC_PROVE:-}" ] || exit 0
  probe "$network" "$emulator_image" node /probe.mjs closed=globalstack:10020 || exit 1
  # Sealed first: nothing can be added to the record that is judged. Every read of arm.py is already in it.
  grader_record "$chain" >"$work/record.json" || exit 1
  read -ra resources <<<"$GSC_PROVE"
  python3 -I "$fixtures/arm.py" proven "$work/record.json" "${resources[@]}"
  exit
fi
record "No egress: an outside host is refused" PASS 0 ""

if have_image "$az_image"; then
  client "Azure CLI" az -v "$fixtures:/fixtures:ro" "$az_image" sh -c "$fetch_certificate && sh /fixtures/azure-cli.sh"
else
  record "Azure CLI" SKIP 0 "image $az_image is not local"
fi

if ! have_image "$az_image"; then
  record "Bicep CLI" SKIP 0 "image $az_image is not local"
elif ! have_image "$bicep_image"; then
  record "Bicep CLI" SKIP 0 "image $bicep_image is not local"
else
  if compile_bicep; then
    client "Bicep CLI" bicep "${bicep_args[@]}" sh -c "$fetch_certificate && sh /fixtures/bicep.sh"
  else
    record "Bicep CLI" FAIL 0 "Bicep compilation or version check failed"
  fi
fi

if [ -z "$tf_mirror" ] || [ ! -x "$tf_mirror/bin/terraform" ] || [ ! -d "$tf_mirror/providers" ]; then
  record "Terraform azurerm" SKIP 0 "set GSC_TF_MIRROR to a directory with bin/terraform and providers/"
elif ! have_image "$python_image"; then
  record "Terraform azurerm" SKIP 0 "image $python_image is not local"
else
  client "Terraform azurerm" terraform -v "$fixtures:/fixtures:ro" -v "$tf_mirror/bin/terraform:/usr/local/bin/terraform:ro" -v "$tf_mirror/providers:/opt/terraform/providers:ro" \
    --env TF_CLI_CONFIG_FILE=/fixtures/terraform/terraform.rc --env CHECKPOINT_DISABLE=1 --env TF_IN_AUTOMATION=1 \
    "$python_image" sh -c "$fetch_certificate && sh /fixtures/terraform.sh"
fi

if [ -z "$py_wheels" ] || [ ! -d "$py_wheels" ]; then
  record "Azure SDK for Python" SKIP 0 "set GSC_PY_WHEELS to a directory with the wheels"
elif ! have_image "$python_image"; then
  record "Azure SDK for Python" SKIP 0 "image $python_image is not local"
else
  client "Azure SDK for Python" python -v "$fixtures:/fixtures:ro" -v "$py_wheels:/wheels:ro" "$python_image" sh -c \
    "$fetch_certificate"' && pip install --quiet --disable-pip-version-check --root-user-action=ignore --no-index --find-links /wheels azure-identity azure-mgmt-resource azure-storage-blob && pip list 2>/dev/null | grep -i "^azure" && python /fixtures/python-sdk.py'
fi

printf '\n%-40s %-6s %8s  %s\n' Client Result Seconds Note
for row in "${rows[@]}"; do
  IFS='|' read -r name result seconds note <<<"$row"
  printf '%-40s %-6s %8s  %s\n' "$name" "$result" "$seconds" "$note"
done
printf 'Total: %ss\n' $((SECONDS - started))
exit "$failed"
