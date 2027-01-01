#!/usr/bin/env bash
# Breaks one safeguard of the Ansible check at a time and requires the run to fail for that reason.
# Needs docker, the emulator image, a kit from prepare-ansible.sh and, for the open network, internet access.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
e2e=$(dirname "$here")
: "${GSC_EMULATOR_IMAGE:?Build and select a local emulator image}"
kit=$(realpath "${GSC_CLIENT_KIT:?Set the prepared client directory}")
source "$here/isolation.sh"
image=$(jq -er .images.ansible "$here/clients.lock.json")
run="gsn-$$"
work=$(mktemp -d -p "$kit")
cleanup() {
  docker ps -aq --filter "name=^$run-" | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker network rm "$run-open" "$run-second" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

# refused <what> <expected text> <command...>
refused() {
  local what=$1 expected=$2 output; shift 2
  if output=$("$@" 2>&1); then
    printf '%s\n' "$output" | tail -40
    echo "NOT REFUSED: $what" >&2; exit 1
  fi
  if ! grep -qF -- "$expected" <<<"$output"; then
    printf '%s\n' "$output" | tail -40
    echo "REFUSED FOR ANOTHER REASON: $what" >&2; exit 1
  fi
  echo "refused as expected: $what: $(grep -F -m1 -- "$expected" <<<"$output" | cut -c1-300)"
}

mkdir -p "$work/no-collection/ans"
cp -al "$kit/ans/lib" "$work/no-collection/ans/lib"
refused "an absent collection" "No such file or directory: '/setup/collections/ansible_collections/azure/azcollection/MANIFEST.json'" \
  env GSC_CLIENT_KIT="$work/no-collection" bash "$e2e/client-rehearsal.sh" ans

# changed_pin <name> <file> <sed expression> <expected text>: preparation must stop before anything is installed.
changed_pin() {
  cp -r "$here" "$work/$1"
  sed -i "$3" "$work/$1/$2"
  if cmp -s "$here/$2" "$work/$1/$2"; then echo "The $1 pin was not changed." >&2; exit 1; fi
  refused "a changed $1 checksum" "$4" bash "$work/$1/prepare-ansible.sh" "$work/$1-kit"
  [ ! -e "$work/$1-kit/ans/lib" ]
}
changed_pin collection clients.lock.json 's/"sha256": "[0-9a-f]\{8\}/"sha256": "00000000/' "computed checksum did NOT match"
changed_pin package ansible-requirements.txt '/^ansible-core==/,+1 s/sha256:[0-9a-f]\{8\}/sha256:00000000/' "DO NOT MATCH THE HASHES"

client() {
  bash "$e2e/second-container-clients.sh" --client -v "$kit/ans:/setup:ro" -v "$1:/fixtures:ro" "${@:2}"
}
refused "a certificate bundle without the emulator's certificate" "CERTIFICATE_VERIFY_FAILED" \
  client "$here" -e REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt -e SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
  "$image" sh /fixtures/ansible.sh /fixtures/group.yml

cp -r "$here" "$work/unlocked"
awk '/- name: Lock the storage account against deletion/ { skip = 1; next } skip && /- name:/ { skip = 0 } !skip' \
  "$here/ansible.yml" >"$work/unlocked/ansible.yml"
[ "$(grep -c 'level: CanNotDelete' "$work/unlocked/ansible.yml")" = 2 ]
refused "a delete without its lock" "The locked delete was not refused with ScopeLocked" \
  client "$work/unlocked" "$image" sh /fixtures/ansible.sh /fixtures/ansible.yml

# The probes and network checks, against an emulator whose isolation is wrong.
docker network create "$run-open" >/dev/null
docker network create --internal "$run-second" >/dev/null
docker run --detach --pull never --name "$run-emulator" --network "$run-open" --network-alias globalstack \
  -e GLOBALSTACK_ALLOWED_HOSTS=globalstack -e GLOBALSTACK_TLS_PORT=4771 -e GLOBALSTACK_TLS_DIR=/tmp/tls \
  -e GLOBALSTACK_AZURE_PROXY=on "$GSC_EMULATOR_IMAGE" >/dev/null
for attempt in $(seq 60); do
  docker exec "$run-emulator" node -e "fetch('http://127.0.0.1:4770/_globalstack/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null && break
  [ "$attempt" -lt 60 ] || { echo 'Emulator unavailable' >&2; exit 1; }
  sleep 1
done
probe() {
  local name=$1; shift
  docker run --rm --pull never --name "$run-probe" -v "$here/probe.mjs:/probe.mjs:ro" "$@" "$GSC_EMULATOR_IMAGE" node /probe.mjs "$name"
}
refused "a network with egress" "is not internal with an isolated gateway" require_isolated_network "$run-open"
refused "a client with the wrong environment" "probe environment: FAILED: HTTPS_PROXY" probe environment --network "$run-open"
refused "a direct connection out" "A direct connection to 1.1.1.1:443 succeeded" probe direct --network "$run-open"
refused "a proxy that passes outside hosts through" "CONNECT to an outside host answered 200, not 403" \
  probe proxy --network "container:$run-emulator" -e HTTPS_PROXY=http://127.0.0.1:4770
refused "a management request without the certificate" "probe https: FAILED" \
  probe https --network "$run-open" -e HTTPS_PROXY=http://globalstack:4770 -e SSL_CERT_FILE=/dev/null
docker network connect "$run-second" "$run-emulator"
refused "a second network attachment" "must be attached to" require_only_network "$run-emulator" "$run-open"
