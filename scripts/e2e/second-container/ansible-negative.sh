#!/usr/bin/env bash
# Runs the Ansible rehearsal, and beside it breaks one safeguard at a time and requires that run to fail for that reason.
# Needs docker, the emulator image, a kit from prepare-ansible.sh and, for the changed pins, the package sources.
set -euo pipefail
evidence=${GSC_EVIDENCE:-}
unset GSC_EVIDENCE
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
e2e=$(dirname "$here")
: "${GSC_EMULATOR_IMAGE:?Build and select a local emulator image}"
kit=$(realpath "${GSC_CLIENT_KIT:?Set the prepared client directory}")
source "$here/isolation.sh"
source "$here/negatives.sh"
export GSC_DEADLINE=$((EPOCHSECONDS + 720))
[[ $GSC_EMULATOR_IMAGE =~ ^sha256:[a-f0-9]{64}$ ]] || exit 70
revision=$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$GSC_EMULATOR_IMAGE")
[ -z "$evidence" ] || [ "$revision" = "${GITHUB_SHA:-}" ] || exit 70
pinned=$(jq -er .images.ansible "$here/clients.lock.json")
image=$(docker image inspect -f '{{.Id}}' "$pinned")
[[ $image =~ ^sha256:[a-f0-9]{64}$ ]] || exit 70
export GSC_CLIENT_ID=$image
work=$(mktemp -d -p "$kit")
run="gsn-${work##*.}"
export GSC_BATCH_OWNER="globalstack.rehearsal.batch=$run"
labels=(--label "$GSC_BATCH_OWNER")
operations="$work/operations"
mapfile -t required_cases < <(awk '$1 == "workload" {print $2}' "$here/cases.tsv")
set -m
cleanup() {
  local status=$? failed=0 staged=
  trap - EXIT
  trap '' INT TERM
  cancel_workers
  export GSC_CLEANUP_DEADLINE=$((EPOCHSECONDS + 35))
  cleanup_owned "$GSC_BATCH_OWNER" || failed=1
  if [ "$status" -eq 0 ] && [ "$failed" -eq 0 ] && [ -n "$evidence" ]; then
    staged=$(mktemp -- "${evidence}.XXXXXX") &&
      python3 -B "$here/evidence.py" shard "$work" "${GSC_SHARD:-1/1}" "$listed" "${#checks[@]}" "$staged" || failed=1
  fi
  finish_evidence "$failed" "$work" "$evidence" "$staged" || failed=1
  if [ "$failed" -ne 0 ]; then
    echo "rehearsal: cleanup or evidence publication failed. Checks exit $status." >&2
    exit 70
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
mkdir "$operations"
printf '%s %s %s\n' "$GSC_EMULATOR_IMAGE" "$revision" "$image" >"$work/emulator"

# rehearsal <name>: the unbroken run, which has to pass.
rehearsal() {
  GSC_EVIDENCE="$work/positive.json" bash "$e2e/client-rehearsal.sh" ans || return 70
  echo "passed: $1"
}
together rehearsal positive
together refused provisioning "arm: gsfaults01: after the create step /subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/gs-faults/providers/Microsoft.Storage/storageAccounts/gsfaults01?api-version=2023-05-01 ended provisioning as Failed" failed_provisioning "$image"

mkdir -p "$work/no-collection/ans"
cp -al "$kit/ans/lib" "$work/no-collection/ans/lib"
together refused collection-missing GSC_COLLECTION_MISSING \
  env GSC_CLIENT_KIT="$work/no-collection" bash "$e2e/client-rehearsal.sh" ans

require_difference() {
  local status=0
  cmp -s "$1" "$2" || status=$?
  [ "$status" -eq 1 ]
}

copy_preparation() {
  mkdir "$1" || return 70
  cp "$here"/{prepare-ansible.sh,isolation.sh,clients.lock.json,ansible-requirements.txt} "$1/"
}

# changed_pin <name> <file> <sed expression> <expected text>: preparation must stop before anything is installed.
changed_pin() {
  local id=$1
  shift
  copy_preparation "$work/$1" || return 70
  sed -i "$3" "$work/$1/$2" || return 70
  require_difference "$here/$2" "$work/$1/$2" || return 70
  refused "$id" "$4" env GSC_PIN_SOURCE="$kit/ans/dist" bash "$work/$1/prepare-ansible.sh" "$work/$1-kit" || return 70
  [ ! -e "$work/$1-kit/ans/lib" ]
}
together changed_pin collection-checksum collection clients.lock.json 's/"sha256": "[0-9a-f]\{8\}/"sha256": "00000000/' "GSC_COLLECTION_CHECKSUM"
together changed_pin package-checksum package ansible-requirements.txt '/^ansible-core==/,+1 s/sha256:[0-9a-f]\{8\}/sha256:00000000/' 'regex:ERROR: THESE PACKAGES DO NOT MATCH THE HASHES FROM THE REQUIREMENTS FILE\..*
    ansible-core==[^
]+
        Expected sha256 00000000[a-f0-9]{56}
             Got        [a-f0-9]{64}'

sed '/^azure-mgmt-web==/,+1d' "$here/ansible-requirements.txt" >"$work/short.lock"
copy_preparation "$work/short"
mv "$work/short.lock" "$work/short/ansible-requirements.txt"
require_difference "$here/ansible-requirements.txt" "$work/short/ansible-requirements.txt"
together refused lock-incomplete "ERROR: No matching distribution found for azure-mgmt-web" \
  env GSC_PIN_SOURCE="$kit/ans/dist" bash "$work/short/prepare-ansible.sh" "$work/short-kit"

client() {
  GSC_VERSION_OBSERVATION="${case_result%.refusals}.versions" \
    bash "$e2e/second-container-clients.sh" --ansible "$kit/ans" "$@"
}
together refused certificate 'regex:arm: rg-gs-ansible: the (start|create) step reported skipped=False, changed=(False|Invalid), failed=True TLS_CERTIFICATE' status=2 \
  client "$here" "$image" REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt

# broken_step <what> <expected text> <file> <sed script> [<file> <sed script>]...
broken_step() {
  local what=$1 expected=$2 broken allowed=2 file
  shift 2
  if [[ $1 == status=* ]]; then
    allowed=${1#status=}
    shift
  fi
  broken=$(mktemp -d -p "$work") || return 70
  chmod 755 "$broken" || return 70
  for file in "$here"/ansible*.{yml,sh,txt,py} "$here"/arm.py "$here"/clients.lock.json; do
    [ ! -f "$file" ] || cp -l "$file" "$broken/${file##*/}" || cp "$file" "$broken/${file##*/}" || return 70
  done
  while [ "$#" -gt 0 ]; do
    sed -i "$2" "$broken/$1" || return 70
    require_difference "$here/$1" "$broken/$1" || return 70
    shift 2
  done
  refused "$what" "$expected" "status=$allowed" client "$broken" "$image"
}
# on_step <keyword: value>: gives the task under test in every step one more keyword.
on_step() { printf '/register: lc_report/a\\  %s' "$1"; }
# claim <step>: that step reports a change whatever the module did. deny <step>: it reports none.
claim() { on_step "changed_when: lc_is == '$1' or lc_report.changed | default(false)"; }
deny() { on_step "changed_when: lc_is != '$1' and lc_report.changed | default(false)"; }
repeat='/lc_is: repeat,/'
# Sed scripts for ansible.yml that take a resource out, so that a run holds only what its broken safeguard needs.
no_storage='/- name: Run the storage account lifecycle$/,/lc_stored:/d'
no_vault='/- name: Run the Key Vault lifecycle$/,/arm\.py purge/d'
no_network='/- name: Run the virtual network lifecycle$/,/lc_stored:/d'
group_only="$no_storage
$no_vault
$no_network"
# Check real omission wiring with the storage lifecycle missing.
together broken_step omitted-storage "arm: gsansstore01 did not complete the lifecycle, steps done: none" status=1 ansible.yml "$no_storage"

group="arm: rg-gs-ansible:"
together broken_step repeat-changed "$group the repeat step reported skipped=False, changed=True, failed=False" ansible-step.yml "$(claim repeat)"
together broken_step repeat-drift "$group after the repeat step differing properties: tags" \
  ansible-step.yml "$(deny repeat)" ansible-create.yml "$repeat s/'initial'}}/'initial', 'drift': 'yes'}}/"
# A repeat that reports no change and sends nothing: only the emulator's record can tell.
together broken_step repeat-no-request "$group the repeat step: the client read nothing of this resource" status=1 \
  ansible-create.yml "$repeat s/lc_do: \"{{ lc_module }}\", lc_args: .*}\$/lc_do: ansible.builtin.ping, lc_args: {}}/" ansible.yml "$group_only"
# The delete fails for a reason of its own, and its report still holds the whole lock error.
together broken_step unrelated-delete "$group the refused step: the report does not say that the lock on this resource refused its delete" \
  ansible-check.yml '/^- name: Check the step$/i\- {ansible.builtin.set_fact: {lc_report: "{{ lc_report | combine({'\''msg'\'': '\''Previous response: '\'' ~ lc_report.msg ~ '\'' Final failure: Timeout'\''}) }}"}, when: "lc_is == '\''refused'\''"}' ansible.yml "$group_only"
together broken_step skipped-check GSC_STEP_SKIPPED status=1 ansible-check.yml '/^- name: Check the step$/a\  when: lc_is != "list"' ansible.yml "$group_only"

# What is stored has to be what the documentation promises, whatever the info module shows.
together broken_step storage-sku 'arm: gsansstore01: after the create step differing properties: sku.name' \
  ansible.yml '/lc_present:.*Standard_LRS/s/Standard_LRS/Standard_GRS/'

# What the info modules show. Each assertion is named by the condition that failed.
before_tasks='/^  tasks:$/a\    - azure.azcollection.azure_rm_resourcegroup: {name: gs-other, location: eastus, auth_source: env'
group_key='/lc_key: {name: "{{ group }}", auth_source: env}$/a\        '
together broken_step info-start GSC_INFO_START ansible.yml \
  "${group_key}lc_list: {auth_source: env}
$before_tasks}"
together broken_step info-count GSC_INFO_COUNT ansible.yml \
  "${group_key}lc_read: {name: gs-nothing, auth_source: env}"
together broken_step info-tag GSC_INFO_TAG ansible.yml \
  "${group_key}lc_read: {name: gs-other, auth_source: env}
$before_tasks, tags: {stage: initial}}"
together broken_step info-properties GSC_INFO_PROPERTIES ansible.yml \
  '/lc_expect: {location:/s/"{{ location }}"/westus/'
together broken_step info-id GSC_INFO_ID ansible.yml \
  "${group_key}lc_read: {name: gs-other, auth_source: env}
$before_tasks, tags: {stage: updated}}"
together broken_step info-listed GSC_INFO_LISTED ansible.yml \
  "${group_key}lc_list: {name: gs-nothing, auth_source: env}"
together broken_step info-list GSC_INFO_LIST \
  ansible-delete.yml '/lc_is: delete,/a\- azure.azcollection.azure_rm_resourcegroup: {name: gs-other, location: eastus, auth_source: env}' \
  ansible.yml "$group_only
${group_key}lc_list: {auth_source: env}"

# The two versions the run reports, and the two settings the playbook requires.
collection=$(jq -er .collection.version "$here/clients.lock.json")
core=$(sed -n 's/^ansible-core==\([^ ]*\).*/\1/p' "$here/ansible-requirements.txt")
together broken_step collection-version GSC_COLLECTION_VERSION status=1 clients.lock.json "s/\"version\": \"$collection\"/\"version\": \"0.0.0\"/"
together broken_step core-version GSC_CORE_VERSION status=1 ansible-requirements.txt "s/^ansible-core==$core/ansible-core==0.0.0/"
together refused proxy-env GSC_ENV_PROXY status=2 client "$here" "$image" HTTPS_PROXY=other
together refused subscription-env GSC_ENV_SUBSCRIPTION status=2 client "$here" "$image" AZURE_SUBSCRIPTION_ID=other

[ "$listed" -eq "${#required_cases[@]}" ]
settle
exposed_grader() {
  local bin="$work/docker-bin" real
  real=$(type -P docker) || return 70
  mkdir "$bin" || return 70
  cat >"$bin/docker" <<'BASH' || return 70
#!/usr/bin/env bash
args=("$@")
for i in "${!args[@]}"; do
  if [ "${args[i]}" = GLOBALSTACK_GRADER_HOST=127.0.0.1 ]; then
    args[i]=GLOBALSTACK_GRADER_HOST=0.0.0.0
  fi
done
if [[ $1 == create || $1 == start || ( $1 == run && " $* " == *'-client '* ) ]]; then
  touch "$GSC_TEST_SENTINEL" || exit 70
fi
exec "$GSC_DOCKER" "${args[@]}"
BASH
  chmod +x "$bin/docker" || return 70
  local status=0
  PATH="$bin:$PATH" GSC_DOCKER="$real" GSC_TEST_SENTINEL="$work/workload-started" \
    bash "$e2e/client-rehearsal.sh" ans || status=$?
  [ ! -e "$work/workload-started" ] || return 70
  return "$status"
}

# The same for every shard, so the first one runs them.
if [[ ${GSC_SHARD:-1/1} == 1/* ]]; then
  case_result="$work/isolation.refusals"
  refuse_broken_isolation
  refused exposed-grader 'probe closed: FAILED: globalstack:10020 accepts connections' exposed_grader
fi
