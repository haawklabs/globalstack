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
  "$image" bash /fixtures/ansible.sh

# broken_step <what> <expected text> <file> <sed script> [<file> <sed script>]...
broken_step() {
  local what=$1 expected=$2; shift 2
  rm -rf "$work/broken"
  cp -r "$here" "$work/broken"
  while [ "$#" -gt 0 ]; do
    sed -i "$2" "$work/broken/$1"
    if cmp -s "$here/$1" "$work/broken/$1"; then echo "Nothing was broken in $1 for: $what" >&2; exit 1; fi
    shift 2
  done
  refused "$what" "$expected" client "$work/broken" "$image" bash /fixtures/ansible.sh
}
# on_step <keyword: value>: gives the task under test in every step one more keyword.
on_step() { printf '/register: lc_report/a\\  %s' "$1"; }
# claim <step>: that step reports a change whatever the module did. deny <step>: it reports none.
claim() { on_step "changed_when: lc_is == '$1' or lc_report.changed | default(false)"; }
deny() { on_step "changed_when: lc_is != '$1' and lc_report.changed | default(false)"; }
# Check mode reports a change and does nothing.
dry() { on_step "check_mode: \"{{ lc_is == '$1' }}\""; }
repeat='/lc_is: repeat,/'
broken_step "a skipped step" "the repeat step reported skipped=True" ansible-step.yml "$(on_step "when: lc_is != 'repeat'")"
broken_step "a create that did nothing" "resourceGroups/rg-gs-ansible?api-version=2022-09-01 answered 404, expected 200" ansible-step.yml "$(dry create)"
broken_step "a repeat that claims a change" "rg-gs-ansible: the repeat step reported skipped=False, changed=True" ansible-step.yml "$(claim repeat)"
# These two repeats claim no change, so only the stored resource can tell.
broken_step "a repeat that deletes the resource" "resourceGroups/rg-gs-ansible?api-version=2022-09-01 answered 404, expected 200" \
  ansible-step.yml "$(deny repeat)" ansible-create.yml "$repeat s/'initial'}}/'initial'}, 'state': 'absent'}/"
broken_step "a repeat that changes the resource" "rg-gs-ansible: after the repeat step tags is" \
  ansible-step.yml "$(deny repeat)" ansible-create.yml "$repeat s/'initial'}}/'initial', 'drift': 'yes'}}/"
broken_step "an update that did nothing" "after the update step tags is" ansible-step.yml "$(dry update)"
broken_step "a read that claims a change" "the read step reported skipped=False, changed=True" ansible-step.yml "$(claim read)"
broken_step "a list that claims a change" "the list step reported skipped=False, changed=True" ansible-step.yml "$(claim list)"
broken_step "a refused delete that reports a change" "the refused step reported skipped=False, changed=True" ansible-step.yml "$(claim refused)"
# A change under the lock, which the refusal that follows does not report and which leaves the stage tag alone.
broken_step "a refused delete that changes the resource" "after the refused step tags is" ansible-delete.yml \
  '/- name: Lock against deletion$/,+1{/command:/a\- {action: "{{ lc_module }}", args: "{{ lc_key | combine(lc_present, {'\''tags'\'': {'\''stage'\'': '\''updated'\'', '\''drift'\'': '\''yes'\''}}) }}"}
}'
broken_step "a delete without its lock" "the refused step reported skipped=False, changed=True, failed=False" ansible-delete.yml '/- name: Lock against deletion$/,+1d'
broken_step "a delete that did nothing" "answered 200, expected 404" ansible-step.yml "$(dry delete)"
broken_step "a skipped check" "A step was skipped." ansible-step.yml '/^- name: Check the step$/a\  when: lc_is != "list"'
broken_step "a lifecycle left out" "gs-ans-vnet01 did not complete the lifecycle, steps done: none" ansible.yml '/- name: Run the virtual network lifecycle$/,/lc_expect:/d'
broken_step "a lifecycle stopped halfway" "rg-gs-ansible did not complete the lifecycle, steps done: start, create, repeat, update, read" \
  ansible.yml '/- name: Refuse, delete and list the resource group$/,+1d'

refuse_broken_isolation
