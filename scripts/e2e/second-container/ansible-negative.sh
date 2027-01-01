#!/usr/bin/env bash
# Runs the Ansible rehearsal, and beside it breaks one safeguard at a time and requires that run to fail for that reason.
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

# rehearsal <name>: the unbroken run, which has to pass.
rehearsal() {
  bash "$e2e/client-rehearsal.sh" ans
  echo "passed: $1"
}
together rehearsal "the unbroken rehearsal"
together refused "a resource whose provisioning failed" "gsfaults01?api-version=2023-05-01 ended provisioning as Failed" failed_provisioning "$image"

mkdir -p "$work/no-collection/ans"
cp -al "$kit/ans/lib" "$work/no-collection/ans/lib"
together refused "an absent collection" "No such file or directory: '/setup/collections/ansible_collections/azure/azcollection/MANIFEST.json'" \
  env GSC_CLIENT_KIT="$work/no-collection" bash "$e2e/client-rehearsal.sh" ans

# changed_pin <name> <file> <sed expression> <expected text>: preparation must stop before anything is installed.
changed_pin() {
  cp -r "$here" "$work/$1"
  sed -i "$3" "$work/$1/$2"
  if cmp -s "$here/$2" "$work/$1/$2"; then echo "The $1 pin was not changed." >&2; exit 1; fi
  refused "a changed $1 checksum" "$4" bash "$work/$1/prepare-ansible.sh" "$work/$1-kit"
  [ ! -e "$work/$1-kit/ans/lib" ]
}
together changed_pin collection clients.lock.json 's/"sha256": "[0-9a-f]\{8\}/"sha256": "00000000/' "sha256sum: WARNING: 1 computed checksum did NOT match"
together changed_pin package ansible-requirements.txt '/^ansible-core==/,+1 s/sha256:[0-9a-f]\{8\}/sha256:00000000/' "Expected sha256 00000000"

sed '/^azure-mgmt-web==/,+1d' "$here/ansible-requirements.txt" >"$work/short.lock"
cp -r "$here" "$work/short"
cp "$work/short.lock" "$work/short/ansible-requirements.txt"
together refused "a lock that misses a collection requirement" "ERROR: No matching distribution found for azure-mgmt-web" \
  bash "$work/short/prepare-ansible.sh" "$work/short-kit"

client() {
  GSC_PROVE=$(jq -er .proven.ansible "$here/clients.lock.json") bash "$e2e/second-container-clients.sh" --client -v "$kit/ans:/setup:ro" -v "$1:/fixtures:ro" "${@:2}"
}
together refused "a certificate bundle without the emulator's certificate" "arm: rg-gs-ansible: the start step reported skipped=False, changed=False, failed=True Task failed: Module failed: Authentication failed: [SSL: CERTIFICATE_VERIFY_FAILED]" \
  client "$here" -e REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt -e SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
  "$image" bash /fixtures/ansible.sh

# broken_step <what> <expected text> <file> <sed script> [<file> <sed script>]...
broken_step() {
  local what=$1 expected=$2 broken; shift 2
  broken=$(mktemp -d -p "$work")
  cp -r "$here/." "$broken"
  while [ "$#" -gt 0 ]; do
    sed -i "$2" "$broken/$1"
    if cmp -s "$here/$1" "$broken/$1"; then echo "Nothing was broken in $1 for: $what" >&2; exit 1; fi
    shift 2
  done
  refused "$what" "$expected" client "$broken" "$image" bash /fixtures/ansible.sh
}
# on_step <keyword: value>: gives the task under test in every step one more keyword.
on_step() { printf '/register: lc_report/a\\  %s' "$1"; }
# claim <step>: that step reports a change whatever the module did. deny <step>: it reports none.
claim() { on_step "changed_when: lc_is == '$1' or lc_report.changed | default(false)"; }
deny() { on_step "changed_when: lc_is != '$1' and lc_report.changed | default(false)"; }
# Check mode reports a change and does nothing.
dry() { on_step "check_mode: \"{{ lc_is == '$1' }}\""; }
repeat='/lc_is: repeat,/'
# Sed scripts for ansible.yml that take a resource out, so that a run holds only what its broken safeguard needs.
no_storage='/- name: Run the storage account lifecycle$/,/lc_stored:/d'
no_vault='/- name: Run the Key Vault lifecycle$/,/arm\.py purge/d'
no_network='/- name: Run the virtual network lifecycle$/,/lc_stored:/d'
group_only="$no_storage
$no_vault
$no_network"
# The longest runs go first. Each service is left out on its own, with the others complete.
together broken_step "a storage account lifecycle left out" "arm: gsansstore01 did not complete the lifecycle, steps done: none" ansible.yml "$no_storage"
together broken_step "a Key Vault lifecycle left out" "arm: gs-ans-vault01 did not complete the lifecycle, steps done: none" ansible.yml "$no_vault"
together broken_step "a virtual network lifecycle left out" "arm: gs-ans-vnet01 did not complete the lifecycle, steps done: none" ansible.yml "$no_network"
together broken_step "a lifecycle stopped halfway" "arm: rg-gs-ansible did not complete the lifecycle, steps done: start, create, repeat, update, read, listed" \
  ansible.yml "$group_only
/- name: Refuse, delete and list the resource group$/,+1d"

group="arm: rg-gs-ansible:"
together broken_step "a skipped step" "$group the repeat step reported skipped=True" ansible-step.yml "$(on_step "when: lc_is != 'repeat'")"
together broken_step "a create that did nothing" "$group after the create step the resource answered 404, not 200" ansible-step.yml "$(dry create)"
together broken_step "a repeat that claims a change" "$group the repeat step reported skipped=False, changed=True" ansible-step.yml "$(claim repeat)"
# These two repeats claim no change, so only the stored resource can tell.
together broken_step "a repeat that deletes the resource" "$group after the repeat step the resource answered 404, not 200" \
  ansible-step.yml "$(deny repeat)" ansible-create.yml "$repeat s/'initial'}}/'initial'}, 'state': 'absent'}/"
together broken_step "a repeat that changes the resource" "$group after the repeat step tags is {\\\"stage\\\": \\\"initial\\\", \\\"drift\\\": \\\"yes\\\"}" \
  ansible-step.yml "$(deny repeat)" ansible-create.yml "$repeat s/'initial'}}/'initial', 'drift': 'yes'}}/"
together broken_step "an update that did nothing" "$group after the update step tags is {\\\"stage\\\": \\\"initial\\\"}" ansible-step.yml "$(dry update)"
together broken_step "a read that claims a change" "$group the read step reported skipped=False, changed=True" ansible-step.yml "$(claim read)"
together broken_step "a list that claims a change" "$group the listed step reported skipped=False, changed=True" ansible-step.yml "$(claim listed)"
together broken_step "a last list that claims a change" "$group the list step reported skipped=False, changed=True" ansible-step.yml "$(claim list)" ansible.yml "$group_only"
together broken_step "a refused delete that reports a change" "$group the refused step reported skipped=False, changed=True, failed=True" ansible-step.yml "$(claim refused)" ansible.yml "$group_only"
# A change under the lock, which the refusal that follows does not report and which leaves the stage tag alone.
together broken_step "a refused delete that changes the resource" "$group after the refused step tags is {\\\"stage\\\": \\\"updated\\\", \\\"drift\\\": \\\"yes\\\"}" ansible-delete.yml \
  '/- name: Lock against deletion$/,+1{/command:/a\- {action: "{{ lc_module }}", args: "{{ lc_key | combine(lc_present, {'\''tags'\'': {'\''stage'\'': '\''updated'\'', '\''drift'\'': '\''yes'\''}}) }}"}
}' ansible.yml "$group_only"
# A repeat that reports no change and sends nothing: only the emulator's record can tell.
together broken_step "a repeat that sends nothing" "$group the repeat step: the client read nothing of this resource" \
  ansible-create.yml "$repeat s/lc_do: \"{{ lc_module }}\", lc_args: .*}\$/lc_do: ansible.builtin.ping, lc_args: {}}/" ansible.yml "$group_only"
# The delete fails for a reason of its own, and its report still holds the whole lock error.
together broken_step "a delete that fails for another reason" "$group the refused step: the report does not say that the lock on this resource refused its delete. It reported: Previous response: Error delete resource group" \
  ansible-step.yml '/^- name: Check the step$/i\- {ansible.builtin.set_fact: {lc_report: "{{ lc_report | combine({'\''msg'\'': '\''Previous response: '\'' ~ lc_report.msg ~ '\'' Final failure: Timeout'\''}) }}"}, when: "lc_is == '\''refused'\''"}' ansible.yml "$group_only"
together broken_step "a delete without its lock" "$group the refused step reported skipped=False, changed=True, failed=False" ansible-delete.yml '/- name: Lock against deletion$/,+1d' ansible.yml "$group_only"
together broken_step "a delete that did nothing" "$group after the delete step the resource answered 200, not 404" ansible-step.yml "$(dry delete)" ansible.yml "$group_only"
together broken_step "a skipped check" "A step was skipped." ansible-step.yml '/^- name: Check the step$/a\  when: lc_is != "list"' ansible.yml "$group_only"

# What is stored has to be what the documentation promises, whatever the info module shows.
together broken_step "a storage account of another kind of redundancy" 'arm: gsansstore01: after the create step sku.name is \"Standard_GRS\", expected \"Standard_LRS\"' \
  ansible.yml '/lc_present:.*Standard_LRS/s/Standard_LRS/Standard_GRS/'
together broken_step "a vault with an access policy" "arm: gs-ans-vault01: after the create step properties.accessPolicies is [{" ansible.yml \
  's/access_policies: \[\]/access_policies: [{tenant_id: 00000000-0000-0000-0000-000000000000, object_id: 00000000-0000-0000-0000-000000000000, keys: [get]}]/' ansible.yml "$no_storage"
together broken_step "a network with a second prefix" "arm: gs-ans-vnet01: after the create step properties.addressSpace.addressPrefixes is " \
  ansible.yml '/address_prefixes_cidr/s|10.42.0.0/16|10.42.0.0/16, 10.43.0.0/16|' ansible.yml "$no_storage
$no_vault"
together broken_step "a network with a subnet" "arm: gs-ans-vnet01: after the create step properties.subnets is [{" ansible-step.yml \
  '/^- name: Check the step$/i\- {azure.azcollection.azure_rm_subnet: {resource_group: "{{ group }}", virtual_network_name: gs-ans-vnet01, name: extra, address_prefix_cidr: 10.42.1.0/24, auth_source: env}, when: "lc_is == \x27create\x27 and lc_api == \x272023-09-01\x27"}' ansible.yml "$no_storage
$no_vault"

# What the info modules show. Each assertion is named by the condition that failed.
before_tasks='/^  tasks:$/a\    - azure.azcollection.azure_rm_resourcegroup: {name: gs-other, location: eastus, auth_source: env'
group_key='/lc_key: {name: "{{ group }}", auth_source: env}$/a\        '
together broken_step "an info module that finds something before the create" "resourceGroups/rg-gs-ansible: the info module found something before the create" ansible.yml \
  "${group_key}lc_list: {auth_source: env}
$before_tasks}"
together broken_step "a read that finds nothing" '"assertion": "lc_report[lc_result] | length == 1"' ansible.yml \
  "${group_key}lc_read: {name: gs-nothing, auth_source: env}"
together broken_step "a read that shows the old tag" "\"assertion\": \"lc_report[lc_result][0].tags.stage == 'updated'\"" ansible.yml \
  "${group_key}lc_read: {name: gs-other, auth_source: env}
$before_tasks, tags: {stage: initial}}"
together broken_step "a read that shows other properties" '"assertion": "lc_report[lc_result][0] | combine(lc_expect) == lc_report[lc_result][0]"' ansible.yml \
  '/lc_expect: {location:/s/"{{ location }}"/westus/'
together broken_step "a read that shows another resource" '"assertion": "lc_report[lc_result][0].id | lower == lc_id | lower"' ansible.yml \
  "${group_key}lc_read: {name: gs-other, auth_source: env}
$before_tasks, tags: {stage: updated}}"
together broken_step "a list that cannot show the resource" "resourceGroups/rg-gs-ansible: the info module does not list the resource" ansible.yml \
  "${group_key}lc_list: {name: gs-nothing, auth_source: env}"
together broken_step "a list that still shows something after the delete" "resourceGroups/rg-gs-ansible: the info module still lists something after the delete" \
  ansible-delete.yml '/lc_is: delete,/a\- azure.azcollection.azure_rm_resourcegroup: {name: gs-other, location: eastus, auth_source: env}' \
  ansible.yml "$group_only
${group_key}lc_list: {auth_source: env}"

# The two versions the run reports, and the two settings the playbook requires.
collection=$(jq -er .collection.version "$here/clients.lock.json")
core=$(sed -n 's/^ansible-core==\([^ ]*\).*/\1/p' "$here/ansible-requirements.txt")
together broken_step "another collection version than the pinned one" "AssertionError: $collection" clients.lock.json "s/\"version\": \"$collection\"/\"version\": \"0.0.0\"/"
together broken_step "another Ansible version than the pinned one" "AssertionError: $core" ansible-requirements.txt "s/^ansible-core==$core/ansible-core==0.0.0/"
for setting in HTTPS_PROXY AZURE_SUBSCRIPTION_ID; do
  together refused "another $setting" "\"assertion\": \"lookup('env', '$setting') == " client "$here" -e "$setting=other" "$image" bash /fixtures/ansible.sh
done

settle
# The same for every shard, so the first one runs them.
[[ ${GSC_SHARD:-1/1} != 1/* ]] || refuse_broken_isolation
