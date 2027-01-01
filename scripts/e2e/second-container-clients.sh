#!/usr/bin/env bash
# Runs unmodified Azure clients in a second container against GlobalStack on a Docker network without egress.
# Each client gets only the variables of "globalstack env --for-container" and the emulator's certificate; TLS verification stays on.
# Needs docker. Never pulls a client image: a client whose image or offline files are missing is reported as SKIP.
# The emulator image is built from this checkout unless GSC_EMULATOR_IMAGE names one, and that build may fetch its base image and packages.
#   GSC_TF_MIRROR   directory with bin/terraform and providers/ (see docs/iac/terraform-offline.md)
#   GSC_PY_WHEELS   directory with wheels of azure-identity, azure-mgmt-resource and azure-storage-blob
# The fixed Ansible path requires a scenario before starting Docker.
set -uo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
fixtures="$root/scripts/e2e/second-container"
source "$fixtures/isolation.sh"
caller_deadline=${GSC_DEADLINE:-}
export GSC_DEADLINE=${GSC_DEADLINE:-$((EPOCHSECONDS + 720))}
mode=${1:-}
proof=${GSC_PROVE:-}
evidence=${GSC_EVIDENCE:-}
case "$mode" in
  --ansible)
    [ "$#" -ge 4 ] || exit 2
    kit=$2 tool_fixtures=$3 tool_image=$4
    shift 4
    proof=$(python3 -I "$fixtures/arm.py" scenario "$tool_fixtures/clients.lock.json") || exit 1
    [ -n "$proof" ] || exit 1 ;;
  --client|--inspected) shift; [ "$#" -gt 0 ] || exit 2 ;;
  '') proof= ;;
  *) echo 'Usage: second-container-clients.sh [--client <docker run arguments> | --inspected <docker create arguments>]' >&2; exit 2 ;;
esac
work="$(mktemp -d)" || exit 1
operations="$work/operations"
run="gsc-${work##*.}"
owner="globalstack.rehearsal=$run"
labels=(--label "$owner")
if [ -n "${GSC_BATCH_OWNER:-}" ]; then
  labels+=(--label "$GSC_BATCH_OWNER")
fi
network="$run-net"
emulator="$run-emulator"
emulator_image="${GSC_EMULATOR_IMAGE:-}"
az_image="${GSC_AZ_IMAGE:-mcr.microsoft.com/azure-cli:2.92.0}"
python_image="${GSC_PYTHON_IMAGE:-python:3.12-bookworm}"
bicep_image="${GSC_BICEP_IMAGE:-ghcr.io/haawklabs/globalstack/bicep:0.48.1}"
tf_mirror="${GSC_TF_MIRROR:-}"
py_wheels="${GSC_PY_WHEELS:-}"
built_image=""
started=$SECONDS
rows=()
failed=0

cleanup() {
  local status=$? failed=0 staged=
  trap - EXIT
  trap '' TERM INT
  export GSC_CLEANUP_DEADLINE=$((EPOCHSECONDS + 35))
  GSC_DEADLINE=$GSC_CLEANUP_DEADLINE
  cleanup_owned "$owner" || failed=1
  if [ -n "$built_image" ]; then
    docker image rm "$built_image" >/dev/null 2>&1 || failed=1
  fi
  if [ "$status" -eq 0 ] && [ "$failed" -eq 0 ] && [ "$mode" = --ansible ] && [ -n "$evidence" ]; then
    staged=$(mktemp -- "${evidence}.XXXXXX") && jq -e --arg commit "${GITHUB_SHA:-}" --arg image "$image_id" \
      --arg client "$client_id" --argjson versions "$versions" '
      . + {commit: $commit, image: $image, clientId: $client, versions: $versions,
           isolation: "passed", cleanup: "passed"}' "$work/proof.json" >"$staged" || failed=1
  fi
  finish_evidence "$failed" "$work" "$evidence" "$staged" || failed=1
  if [ "$failed" -ne 0 ]; then
    echo "rehearsal: cleanup or evidence publication failed. Workload exit $status." >&2
    exit 70
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

mkdir "$operations" || exit 70

have_image() { docker image inspect "$1" >/dev/null 2>&1; }
record() { rows+=("$1|$2|$3|$4"); [ "$2" = FAIL ] && failed=1; printf '%s: %s (%ss) %s\n' "$1" "$2" "$3" "$4"; }

# client <row name> <container suffix> <docker run arguments...>: PASS when the container exits 0.
client() {
  local name="$1" suffix="$2" begin=$SECONDS result=PASS versions; shift 2
  docker_seconds=900 docker run "${labels[@]}" --log-driver none --rm --pull never --name "$run-$suffix" --network "$network" --env-file "$work/client.env" "$@" >"$work/$suffix.log" 2>&1 || result=FAIL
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
  docker_seconds=600 docker build --quiet -t "$emulator_image" -f "$root/templates/emulator/Dockerfile" "$root" >/dev/null || { echo "The emulator image did not build." >&2; exit 1; }
  built_image="$emulator_image"
fi

if [ "$mode" = --ansible ]; then
  emulator_image=$(docker image inspect -f '{{.Id}}' "$emulator_image") || exit 70
  pinned=$(jq -er .images.ansible "$fixtures/clients.lock.json") || exit 70
  client_id=$(docker image inspect -f '{{.Id}}' "$pinned") || exit 70
  selected=$(docker image inspect -f '{{.Id}}' "$tool_image") || exit 70
  [[ $client_id == "$selected" && $client_id == "${GSC_CLIENT_ID:-$client_id}" ]] || exit 70
  tool_image=$client_id
fi

docker network create "${labels[@]}" --internal --opt com.docker.network.bridge.gateway_mode_ipv4=isolated "$network" >/dev/null || exit 1
# The record is the grader interface's. It listens on the emulator's own loopback, and the token never enters a client.
grader=()
if [ -n "$proof" ]; then
  GLOBALSTACK_GRADER_TOKEN=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
  export GLOBALSTACK_GRADER_TOKEN
  grader=(--no-healthcheck --env GLOBALSTACK_GRADER_TOKEN --env GLOBALSTACK_GRADER_PORT=10020
    --env GLOBALSTACK_GRADER_HOST=127.0.0.1 --env GLOBALSTACK_GRADER_ACTIVITY_FULL=refuse)
fi
docker run "${labels[@]}" --detach --pull never --name "$emulator" --network "$network" --network-alias globalstack "${grader[@]}" \
  "${service_limits[@]}" \
  --env GLOBALSTACK_ALLOWED_HOSTS=globalstack --env GLOBALSTACK_TLS_PORT=4771 --env GLOBALSTACK_TLS_DIR=/tmp/globalstack-tls \
  --env GLOBALSTACK_AZURE_PROXY=strict --env GLOBALSTACK_OUTBOUND=deny "$emulator_image" >/dev/null || exit 1
if [ "$mode" = --ansible ]; then same_image "$emulator" "$emulator_image" || exit 70; fi
healthy=""
for _ in $(seq 1 60); do
  if docker_seconds=3 docker exec "$emulator" node -e "fetch('http://127.0.0.1:4770/_globalstack/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then healthy=1; break; fi
  sleep 1
done
[ -n "$healthy" ] || { echo "GlobalStack did not start." >&2; exit 1; }

# The documented client setup, turned into a file for docker run --env-file.
(ulimit -f 128; docker exec "$emulator" node --input-type=module -e \
  "import { main } from './apps/emulator/cli.mjs'; process.exitCode = await main(['env', '--for-container', 'globalstack']);" \
  | sed -n "s/^export \([A-Z_]*\)='\(.*\)'$/\1=\2/p" >"$work/client.env") || exit 1
grep -q '^HTTPS_PROXY=http://globalstack:4770$' "$work/client.env" || { echo "globalstack env --for-container printed no proxy setting." >&2; exit 1; }

(ulimit -f 128; docker exec "$emulator" node -e "
  fetch('http://127.0.0.1:4770/_globalstack/tls/certificate', { signal: AbortSignal.timeout(5000) }).then(async response => {
    if (!response.ok) throw Error('Certificate unavailable');
    process.stdout.write(await response.text());
  })" >"$work/ca.crt") || exit 1
grep -q 'BEGIN CERTIFICATE' "$work/ca.crt" || exit 1
chmod 644 "$work/ca.crt"

# No client runs unless the isolation holds.
require_isolated_network "$network" && require_only_network "$emulator" "$network" && require_members "$network" "$emulator" || exit 1
# probe <network> <probe.mjs and docker run arguments>
probe() {
  docker_seconds=45 docker run "${labels[@]}" --rm --pull never --name "$run-probe" "${client_limits[@]}" --network "$1" --env-file "$work/client.env" \
    -v "$work/ca.crt:/tmp/globalstack-ca.crt:ro" -v "$fixtures/probe.mjs:/probe.mjs:ro" "${@:2}"
}
probe "$network" "$emulator_image" node /probe.mjs || exit 1
# A remote caller is refused in every proxy mode; only a loopback caller shows that the mode is strict.
probe "container:$emulator" -e HTTPS_PROXY=http://127.0.0.1:4770 "$emulator_image" node /probe.mjs proxy || exit 1

if [ -n "$mode" ]; then
  grader_record() { docker_seconds=50 docker exec -i "$emulator" node --input-type=module - "$1" <"$fixtures/record.mjs"; }
  if [ -n "$proof" ]; then
    chain=$(grader_record chain) || exit 1
    probe "$network" "$emulator_image" node /probe.mjs closed=globalstack:10020 || exit 1
  fi
  args=(--pull never --name "$run-client" "${labels[@]}" --network "$network"
    --env-file "$work/client.env")
  if [ "$mode" = --ansible ]; then
    overrides=()
    for setting in "$@"; do
      case "$setting" in
        HTTPS_PROXY=*|AZURE_SUBSCRIPTION_ID=*|REQUESTS_CA_BUNDLE=*|SSL_CERT_FILE=*) overrides+=(-e "$setting") ;;
        *) exit 2 ;;
      esac
    done
    docker create "${args[@]}" "${client_limits[@]}" -e HOME=/tmp -e USER=nobody -e PYTHONDONTWRITEBYTECODE=1 \
      -e ANSIBLE_LOCAL_TEMP=/tmp/ansible-local -e ANSIBLE_REMOTE_TEMP=/tmp/ansible-remote \
      -e NODE_EXTRA_CA_CERTS=/opt/globalstack-ca.crt -e REQUESTS_CA_BUNDLE=/opt/globalstack-ca.crt -e SSL_CERT_FILE=/opt/globalstack-ca.crt \
      -v "$work/ca.crt:/opt/globalstack-ca.crt:ro" \
      -v "$kit:/setup:ro" -v "$tool_fixtures:/fixtures:ro" "${overrides[@]}" "$tool_image" bash /fixtures/ansible.sh >/dev/null || exit 1
    require_only_network "$run-client" "$network" && require_members "$network" "$emulator" "$run-client" \
      && require_client_limits "$run-client" "$network" "$kit" "$tool_fixtures" "$work/ca.crt" || exit 1
    same_image "$run-client" "$client_id" || exit 70
    image_id=$emulator_image
    core=$(sed -n 's/^ansible-core==\([^ ]*\).*/\1/p' "$tool_fixtures/ansible-requirements.txt") || exit 1
    collection=$(jq -er .collection.version "$tool_fixtures/clients.lock.json") || exit 1
    attached=0
    (docker_seconds=480 docker start --attach "$run-client" 2>&1 | head -c 4097 >"$work/client.log") || attached=$?
    [ "$(wc -c <"$work/client.log")" -le 4096 ] || exit 70
    state=$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}' "$run-client") || exit 70
    case "$state" in
      "exited $attached false") [[ $attached =~ ^[012]$ ]] || exit 70 ;;
      *) exit 70 ;;
    esac
    IFS= read -r first <"$work/client.log" || first=
    if [[ $first == '{'* ]]; then
      versions=$(jq -cse --arg core "$core" --arg collection "$collection" '
        select(. == [{core: $core, collection: $collection}]) | .[0]' <<<"$first") || exit 70
      if [ -n "${GSC_VERSION_OBSERVATION:-}" ]; then
        printf '%s\n' "$versions" >"$GSC_VERSION_OBSERVATION" || exit 70
      fi
      if [ "$attached" -ne 0 ]; then tail -n +2 "$work/client.log"; exit "$attached"; fi
      [ "$(wc -c <"$work/client.log")" -eq "$((${#first} + 1))" ] || exit 70
    else
      [ "$attached" -ne 0 ] || exit 70
      cat "$work/client.log"
      exit "$attached"
    fi
  elif [ "$mode" = --inspected ]; then
    docker create "${args[@]}" --log-driver none -v "$work/ca.crt:/tmp/globalstack-ca.crt:ro" "$@" >/dev/null || exit 1
    require_only_network "$run-client" "$network" && require_members "$network" "$emulator" "$run-client" || exit 1
    GSC_DEADLINE=${caller_deadline:-$((EPOCHSECONDS + 900))} docker_seconds=900 docker start --attach "$run-client" || exit
  else
    GSC_DEADLINE=${caller_deadline:-$((EPOCHSECONDS + 900))} docker_seconds=900 docker run --rm "${args[@]}" -v "$work/ca.crt:/tmp/globalstack-ca.crt:ro" "$@" || exit
  fi
  [ -n "$proof" ] || exit 0
  if [ "$mode" != --ansible ]; then GSC_DEADLINE=${caller_deadline:-$((EPOCHSECONDS + 60))}; fi
  grader_record "$chain" | head -c 33554433 >"$work/record.json" || exit 1
  [ "$(wc -c <"$work/record.json")" -le 33554432 ] || exit 1
  read -ra resources <<<"$proof"
  timeout --foreground --kill-after=2s 30s node "$fixtures/record.mjs" --verify "$work/record.json" "$chain" |
    timeout --foreground --kill-after=2s 30s python3 -I "$fixtures/arm.py" proven - "${resources[@]}" >"$work/proof.json" || exit 1
  exit 0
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
  mkdir -p "$work/compiled"
  if docker run "${labels[@]}" --log-driver none --rm --pull never --name "$run-bicep-build" --network none -v "$fixtures:/w:ro" "$bicep_image" build /w/main.bicep --stdout >"$work/compiled/main.json" 2>"$work/bicep-build.log"; then
    chmod -R a+rX "$work/compiled"
    if ! bicep_version="$(docker_seconds=60 docker run "${labels[@]}" --log-driver none --rm --pull never --name "$run-bicep-version" --network none "$bicep_image" --version)" || [ -z "$bicep_version" ]; then
      record "Bicep CLI" FAIL 0 "no Bicep version"
    else
      client "Bicep CLI" bicep --env "GSC_BICEP_VERSION=$bicep_version" -v "$fixtures:/fixtures:ro" -v "$work/compiled:/compiled:ro" "$az_image" sh -c "$fetch_certificate && sh /fixtures/bicep.sh"
    fi
  else
    cat "$work/bicep-build.log"; record "Bicep CLI" FAIL 0 "bicep build failed"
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
