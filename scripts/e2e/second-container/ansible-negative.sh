#!/usr/bin/env bash
# Breaks one safeguard of the Ansible check at a time and requires the run to fail for that reason.
# Needs docker, the emulator image, a kit from prepare-ansible.sh and, for the changed pins, the package sources.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
e2e=$(dirname "$here")
: "${GSC_EMULATOR_IMAGE:?Build and select a local emulator image}"
kit=$(realpath "${GSC_CLIENT_KIT:?Set the prepared client directory}")
source "$here/isolation.sh"
source "$here/negatives.sh"
image=$(jq -er .images.ansible "$here/clients.lock.json")
run="gsn-$$"
work=$(mktemp -d -p "$kit")
cleanup() {
  docker ps -aq --filter "name=^$run-" | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker network rm "$run-open" "$run-second" "$run-outside" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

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

sed '/^azure-mgmt-web==/,+1d' "$here/ansible-requirements.txt" >"$work/short.lock"
cp -r "$here" "$work/short"
cp "$work/short.lock" "$work/short/ansible-requirements.txt"
refused "a lock that misses a collection requirement" "No matching distribution found for azure-mgmt-web" \
  bash "$work/short/prepare-ansible.sh" "$work/short-kit"

client() {
  bash "$e2e/second-container-clients.sh" --client -v "$kit/ans:/setup:ro" -v "$1:/fixtures:ro" "${@:2}"
}
refused "a certificate bundle without the emulator's certificate" "CERTIFICATE_VERIFY_FAILED" \
  client "$here" -e REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt -e SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
  "$image" bash /fixtures/ansible.sh /fixtures/group.yml

# broken_step <what> <sed script> <expected text> [file]: the first lifecycle in ansible.yml is the storage account's.
broken_step() {
  local file=${4:-lifecycle.yml}
  rm -rf "$work/broken"
  cp -r "$here" "$work/broken"
  sed -i "$2" "$work/broken/$file"
  if cmp -s "$here/$file" "$work/broken/$file"; then echo "No step was broken for: $1" >&2; exit 1; fi
  refused "$1" "$3" client "$work/broken" "$image" bash /fixtures/ansible.sh /fixtures/ansible.yml
}
# Check mode reports a change and does nothing.
broken_step "a create that did nothing" '/^- name: Create$/a\  check_mode: true' "storageAccounts/gsansstore01?api-version=2023-05-01 answered 404, expected 200"
broken_step "a skipped repeat" '/^- name: Repeat the create$/a\  when: false' "storage account: the repeat was skipped or reported a change"
# Each broken repeat claims no change, so only reading the stored resource can tell.
repeat='/^- name: Repeat the create$/,/register: lc_step/'
silent='/^- name: Repeat the create$/a\  changed_when: false'
broken_step "a repeat that deletes" "$repeat s/'initial'}}/'initial'}, 'state': 'absent'}/
$silent" "storageAccounts/gsansstore01?api-version=2023-05-01 answered 404, expected 200"
broken_step "a repeat that changes the resource" "$repeat s/'initial'}}/'initial', 'drift': 'yes'}}/
$silent" "storage account: the repeat changed the stored resource"
broken_step "an update that did nothing" '/^- name: Update the tag$/a\  check_mode: true' "has stage initial, expected updated"
broken_step "a refused delete that reports a change" '/^    - name: Try to delete$/a\      changed_when: true' "storage account: the refused delete reported a change"
broken_step "a skipped resource group create" '/- name: Create the resource group$/a\          when: false' \
  "resource group: the create was skipped or reported no change" ansible.yml
broken_step "a resource group create that did nothing" '/- name: Create the resource group$/a\          check_mode: true' \
  "resourceGroups/rg-gs-ansible?api-version=2022-09-01 answered 404, expected 200" ansible.yml
broken_step "a skipped delete" '/^- name: Delete$/a\  when: false' "storage account: the delete was skipped or reported no change"
broken_step "a delete without its lock" '/- name: Lock against deletion$/,+1d' "storage account: the locked delete was not refused with ScopeLocked"
broken_step "a skipped read" '/^- name: Check the state after the delete$/a\  when: false' "A step was skipped in /fixtures/ansible.yml"

refuse_broken_isolation
