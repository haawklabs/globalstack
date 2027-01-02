#!/usr/bin/env bash
set -euo pipefail

source /opt/globalstack/stages/arm-contract/common.sh

if is_native_hcl_platform; then
  tool="$(hcl_tool)"
  log_stage destroy "destroying native HCL resources with ${tool} against provider=${PROVIDER:-${GLOBALSTACK_TARGET_PROVIDER}}"
  setup_native_hcl_auth
  mapfile -t vars < <(hcl_var_args)
  if "${tool}" -chdir="${PLATFORM_WORK_DIR}/lib" destroy -auto-approve -input=false -refresh=false -no-color "${vars[@]}" >"${REPORT_DIR}/native-destroy-stdout.log" 2>"${REPORT_DIR}/native-destroy-stderr.log"; then
    write_stage_report destroy PASS "${tool} native provider destroy succeeded"
    exit 0
  fi
  write_stage_report destroy FAIL "${tool} native provider destroy failed; see native destroy stderr/stdout reports"
  exit 1
fi

if is_native_pulumi_platform; then
  log_stage destroy "destroying native Pulumi resources against provider=${PROVIDER:-${GLOBALSTACK_TARGET_PROVIDER}}"
  setup_native_pulumi_auth
  if pulumi_login_local >"${REPORT_DIR}/native-destroy-stdout.log" 2>"${REPORT_DIR}/native-destroy-stderr.log" \
    && pulumi_select_or_init_stack >>"${REPORT_DIR}/native-destroy-stdout.log" 2>>"${REPORT_DIR}/native-destroy-stderr.log" \
    && pulumi -C "${PLATFORM_WORK_DIR}" destroy --yes --skip-preview --non-interactive >>"${REPORT_DIR}/native-destroy-stdout.log" 2>>"${REPORT_DIR}/native-destroy-stderr.log"; then
    write_stage_report destroy PASS "Pulumi native provider destroy succeeded"
    exit 0
  fi
  write_stage_report destroy FAIL "Pulumi native provider destroy failed; see native destroy stderr/stdout reports"
  exit 1
fi

if is_native_ansible_platform; then
  log_stage destroy "destroying native Ansible resources against provider=${PROVIDER:-${GLOBALSTACK_TARGET_PROVIDER}}"
  setup_native_ansible_auth
  resource_group="$(resource_group_name)"
  destroy_playbook="${PLATFORM_WORK_DIR}/.globalstack-ansible-destroy.yml"
  cat > "${destroy_playbook}" <<YAML
---
- name: Destroy GlobalStack Azure Ansible sample
  hosts: localhost
  gather_facts: false
  collections:
    - azure.azcollection
  tasks:
    - name: Delete resource group
      azure_rm_resourcegroup:
        name: "${resource_group}"
        state: absent
        force_delete_nonempty: true
        auth_source: env
YAML
  if ansible-playbook -i "$(ansible_inventory_path)" "${destroy_playbook}" >"${REPORT_DIR}/native-destroy-stdout.log" 2>"${REPORT_DIR}/native-destroy-stderr.log"; then
    write_stage_report destroy PASS "Ansible Azure modules destroy succeeded"
    exit 0
  fi
  write_stage_report destroy FAIL "Ansible Azure modules destroy failed; see native destroy stderr/stdout reports"
  exit 1
fi

if is_native_azd_platform; then
  log_stage destroy "destroying with azd down against provider=${PROVIDER:-${GLOBALSTACK_TARGET_PROVIDER}}"
  if { setup_native_azd && run_azd down --force --purge --no-prompt; } >"${REPORT_DIR}/native-destroy-stdout.log" 2>"${REPORT_DIR}/native-destroy-stderr.log"; then
    write_stage_report destroy PASS "azd down succeeded"
    exit 0
  fi
  write_stage_report destroy FAIL "azd down failed; see native destroy stderr/stdout reports"
  exit 1
fi

if is_native_powershell_platform; then
  log_stage destroy "destroying native Azure PowerShell resources against provider=${PROVIDER:-${GLOBALSTACK_TARGET_PROVIDER}}"
  setup_native_cli_auth
  if run_powershell "Remove-AzResourceGroup -Name \$env:GLOBALSTACK_RESOURCE_GROUP_NAME -Force | Out-Null" >"${REPORT_DIR}/native-destroy-stdout.log" 2>"${REPORT_DIR}/native-destroy-stderr.log"; then
    write_stage_report destroy PASS "Remove-AzResourceGroup succeeded"
    exit 0
  fi
  write_stage_report destroy FAIL "Remove-AzResourceGroup failed; see native destroy stderr/stdout reports"
  exit 1
fi

if is_native_cli_platform; then
  log_stage destroy "destroying native Azure CLI REST resources against provider=${PROVIDER:-${GLOBALSTACK_TARGET_PROVIDER}}"
  setup_native_cli_auth
  resource_group="$(resource_group_name)"
  cleanup_url="${ARM_ENDPOINT%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourcegroups/${resource_group}?api-version=2021-04-01"
  if az rest \
    --method delete \
    --url "${cleanup_url}" \
    --headers "Authorization=Bearer ${AZURE_ACCESS_TOKEN}" \
    --skip-authorization-header \
    -o json >"${REPORT_DIR}/native-destroy-stdout.log" 2>"${REPORT_DIR}/native-destroy-stderr.log"; then
    write_stage_report destroy PASS "Azure CLI REST resource group delete succeeded"
    exit 0
  fi
  write_stage_report destroy FAIL "Azure CLI REST resource group delete failed; see native destroy stderr/stdout reports"
  exit 1
fi

log_stage destroy "deleting task resource group against provider=${PROVIDER:-${GLOBALSTACK_TARGET_PROVIDER}}"
read_runner_token destroy
resource_group="$(resource_group_name)"
cleanup_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourcegroups/${resource_group}?api-version=2021-04-01"

: > "${RUNNER_PRIVATE_DIR}/cleanup.json"
if ! status="$(
  curl -sS --max-time 30 --max-filesize 16777216 \
    -X DELETE \
    -H "Authorization: Bearer ${token}" \
    -H 'content-type: application/json' \
    -o "${RUNNER_PRIVATE_DIR}/cleanup.json" \
    -w '%{http_code}' \
    "${cleanup_url}"
)"; then
  write_stage_report destroy FAIL "ARM resource group cleanup request did not complete"
  exit 1
fi
redact_runner_output < "${RUNNER_PRIVATE_DIR}/cleanup.json" > "${PLATFORM_CLEANUP_RESPONSE}"

case "${status}" in
  200|202|204)
    if [ "${PLATFORM_ID}" = "azure-arm-json" ] && is_globalstack_provider; then
      deployment_url="$(arm_deployment_url)"
      if ! curl -fsS --max-time 30 -o /dev/null -X DELETE -H "Authorization: Bearer ${token}" "${deployment_url}"; then
        write_stage_report destroy FAIL "ARM deployment history cleanup failed"
        exit 1
      fi
    fi
    write_stage_report destroy PASS "Resource group cleanup returned HTTP ${status}"
    ;;
  *)
    write_stage_report destroy FAIL "Resource group cleanup returned HTTP ${status}"
    exit 1
    ;;
esac
