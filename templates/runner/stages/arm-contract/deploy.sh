#!/usr/bin/env bash
set -euo pipefail

source /opt/globalstack/stages/arm-contract/common.sh

if is_native_hcl_platform; then
  tool="$(hcl_tool)"
  log_stage deploy "deploying native HCL with ${tool} against provider=${PROVIDER:-${GLOBALSTACK_TARGET_PROVIDER}}"
  read_runner_token deploy
  runner_keep_private PLATFORM_NATIVE_STDOUT PLATFORM_NATIVE_STDERR PLATFORM_NATIVE_OUTPUTS PLATFORM_DEPLOYMENT_RESPONSE
  setup_native_hcl_auth
  mapfile -t vars < <(hcl_var_args)
  if ! "${tool}" -chdir="${PLATFORM_WORK_DIR}/lib" init -input=false >"${PLATFORM_NATIVE_STDOUT}" 2>"${PLATFORM_NATIVE_STDERR}"; then
    write_stage_report deploy FAIL "${tool} init failed; see native stderr/stdout reports"
    exit 1
  fi
  if ! "${tool}" -chdir="${PLATFORM_WORK_DIR}/lib" apply -auto-approve -input=false -refresh=false -no-color "${vars[@]}" >>"${PLATFORM_NATIVE_STDOUT}" 2>>"${PLATFORM_NATIVE_STDERR}"; then
    write_stage_report deploy FAIL "${tool} apply failed; see native stderr/stdout reports"
    exit 1
  fi
  if ! "${tool}" -chdir="${PLATFORM_WORK_DIR}/lib" output -json > "${PLATFORM_NATIVE_OUTPUTS}" 2>>"${PLATFORM_NATIVE_STDERR}"; then
    write_stage_report deploy FAIL "${tool} output -json failed; see native stderr/stdout reports"
    exit 1
  fi
  resource_group="$(resource_group_name)"
  storage_account="$(storage_account_name)"
  rg_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourcegroups/${resource_group}?api-version=2021-04-01"
  runner_save_answer "${REPORT_DIR}/resource-group-get.json" curl -fsS \
    -H "Authorization: Bearer ${token}" \
    -H 'content-type: application/json' \
    "${rg_url}"
  require_stage_check deploy "ARM returned an unexpected resource group name" jq -e --arg name "${resource_group}" '.name == $name' "${runner_answer}" >/dev/null
  write_native_hcl_deployment_response "${tool}" "${resource_group}" "${storage_account}"
  write_stage_report deploy PASS "${tool} native provider apply succeeded"
  exit 0
fi

if is_native_pulumi_platform; then
  log_stage deploy "deploying native Pulumi program against provider=${PROVIDER:-${GLOBALSTACK_TARGET_PROVIDER}}"
  read_runner_token deploy
  runner_keep_private PLATFORM_NATIVE_STDOUT PLATFORM_NATIVE_STDERR PLATFORM_NATIVE_OUTPUTS PLATFORM_DEPLOYMENT_RESPONSE
  if [ "${PLATFORM_ID}" = "azure-pulumi-yaml" ]; then
    setup_native_pulumi_auth
  fi
  if ! pulumi_install_dependencies; then
    write_stage_report deploy FAIL "Pulumi dependency installation failed; see pulumi install stderr/stdout reports"
    exit 1
  fi
  if [ "${PLATFORM_ID}" != "azure-pulumi-yaml" ]; then
    setup_native_pulumi_auth
  fi
  if ! pulumi_login_local >"${PLATFORM_NATIVE_STDOUT}" 2>"${PLATFORM_NATIVE_STDERR}"; then
    write_stage_report deploy FAIL "pulumi login failed; see native stderr/stdout reports"
    exit 1
  fi
  if ! pulumi_select_or_init_stack >>"${PLATFORM_NATIVE_STDOUT}" 2>>"${PLATFORM_NATIVE_STDERR}"; then
    write_stage_report deploy FAIL "pulumi stack init/select failed; see native stderr/stdout reports"
    exit 1
  fi
  if ! pulumi_configure_stack >>"${PLATFORM_NATIVE_STDOUT}" 2>>"${PLATFORM_NATIVE_STDERR}"; then
    write_stage_report deploy FAIL "pulumi config failed; see native stderr/stdout reports"
    exit 1
  fi
  pulumi_args=()
  if [ "${GLOBALSTACK_PULUMI_EXPECT_NO_CHANGES:-0}" = "1" ]; then
    pulumi_args+=(--expect-no-changes)
  fi
  if ! pulumi -C "${PLATFORM_WORK_DIR}" up --yes --skip-preview --non-interactive "${pulumi_args[@]}" >>"${PLATFORM_NATIVE_STDOUT}" 2>>"${PLATFORM_NATIVE_STDERR}"; then
    write_stage_report deploy FAIL "pulumi up failed; see native stderr/stdout reports"
    exit 1
  fi
  resource_group="$(resource_group_name)"
  storage_account="$(storage_account_name)"
  rg_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourcegroups/${resource_group}?api-version=2021-04-01"
  runner_save_answer "${REPORT_DIR}/resource-group-get.json" curl -fsS \
    -H "Authorization: Bearer ${token}" \
    -H 'content-type: application/json' \
    "${rg_url}"
  require_stage_check deploy "ARM returned an unexpected resource group name" jq -e --arg name "${resource_group}" '.name == $name' "${runner_answer}" >/dev/null
  pulumi -C "${PLATFORM_WORK_DIR}" stack output --json > "${PLATFORM_NATIVE_OUTPUTS}"
  redact_runner_output < "${PLATFORM_NATIVE_OUTPUTS}" > "${REPORT_DIR}/pulumi-outputs.json"
  write_native_pulumi_deployment_response "${resource_group}" "${storage_account}"
  write_stage_report deploy PASS "Pulumi native provider up succeeded"
  exit 0
fi

if is_native_ansible_platform; then
  log_stage deploy "deploying native Ansible Azure modules against provider=${PROVIDER:-${GLOBALSTACK_TARGET_PROVIDER}}"
  read_runner_token deploy
  runner_keep_private PLATFORM_NATIVE_STDOUT PLATFORM_NATIVE_STDERR PLATFORM_NATIVE_OUTPUTS PLATFORM_DEPLOYMENT_RESPONSE
  setup_native_ansible_auth
  if ! ansible-playbook -i "$(ansible_inventory_path)" "$(ansible_playbook_path)" >"${PLATFORM_NATIVE_STDOUT}" 2>"${PLATFORM_NATIVE_STDERR}"; then
    write_stage_report deploy FAIL "ansible-playbook failed; see native stderr/stdout reports"
    exit 1
  fi
  resource_group="$(resource_group_name)"
  storage_account="$(storage_account_name)"
  rg_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourcegroups/${resource_group}?api-version=2021-04-01"
  storage_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourceGroups/${resource_group}/providers/Microsoft.Storage/storageAccounts/${storage_account}?api-version=2023-01-01"
  runner_save_answer "${REPORT_DIR}/resource-group-get.json" curl -fsS \
    -H "Authorization: Bearer ${token}" \
    -H 'content-type: application/json' \
    "${rg_url}"
  require_stage_check deploy "ARM returned an unexpected resource group name" jq -e --arg name "${resource_group}" '.name == $name' "${runner_answer}" >/dev/null
  runner_save_answer "${REPORT_DIR}/storage-account-get.json" curl -fsS \
    -H "Authorization: Bearer ${token}" \
    -H 'content-type: application/json' \
    "${storage_url}"
  require_stage_check deploy "ARM returned an unexpected storage account name" jq -e --arg name "${storage_account}" '.name == $name' "${runner_answer}" >/dev/null
  write_native_ansible_deployment_response "${resource_group}" "${storage_account}"
  write_stage_report deploy PASS "Ansible Azure modules completed successfully"
  exit 0
fi

if is_native_azd_platform; then
  log_stage deploy "deploying with azd up against provider=${PROVIDER:-${GLOBALSTACK_TARGET_PROVIDER}}"
  read_runner_token deploy
  runner_keep_private PLATFORM_NATIVE_STDOUT PLATFORM_NATIVE_STDERR PLATFORM_NATIVE_OUTPUTS PLATFORM_DEPLOYMENT_RESPONSE
  if ! { setup_native_azd && run_azd up --no-prompt; } >"${PLATFORM_NATIVE_STDOUT}" 2>"${PLATFORM_NATIVE_STDERR}"; then
    write_stage_report deploy FAIL "azd up failed; see native stderr/stdout reports"
    exit 1
  fi
  resource_group="$(resource_group_name)"
  storage_account="$(storage_account_name)"
  rg_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourcegroups/${resource_group}?api-version=2021-04-01"
  storage_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourceGroups/${resource_group}/providers/Microsoft.Storage/storageAccounts/${storage_account}?api-version=2023-01-01"
  runner_save_answer "${REPORT_DIR}/resource-group-get.json" curl -fsS -H "Authorization: Bearer ${AZURE_ACCESS_TOKEN}" "${rg_url}"
  require_stage_check deploy "ARM returned an unexpected resource group name" jq -e --arg name "${resource_group}" '.name == $name' "${runner_answer}" >/dev/null
  runner_save_answer "${REPORT_DIR}/storage-account-get.json" curl -fsS -H "Authorization: Bearer ${AZURE_ACCESS_TOKEN}" "${storage_url}"
  require_stage_check deploy "ARM returned an unexpected storage account name" jq -e --arg name "${storage_account}" '.name == $name' "${runner_answer}" >/dev/null
  run_azd env get-values --output json 2>/dev/null | jq 'with_entries(.value = {type: "string", value: .value})' > "${PLATFORM_NATIVE_OUTPUTS}" || true
  write_native_cli_deployment_response "${resource_group}" "${storage_account}" NativeAzureDeveloperCli azd azd-up
  write_stage_report deploy PASS "azd up completed successfully"
  exit 0
fi

if is_native_powershell_platform; then
  log_stage deploy "deploying native Azure PowerShell script against provider=${PROVIDER:-${GLOBALSTACK_TARGET_PROVIDER}}"
  read_runner_token deploy
  runner_keep_private PLATFORM_NATIVE_STDOUT PLATFORM_NATIVE_STDERR PLATFORM_NATIVE_OUTPUTS PLATFORM_DEPLOYMENT_RESPONSE
  setup_native_cli_auth
  if ! run_powershell "& ./lib/deploy.ps1" >"${PLATFORM_NATIVE_STDOUT}" 2>"${PLATFORM_NATIVE_STDERR}"; then
    write_stage_report deploy FAIL "Azure PowerShell deploy script failed; see native stderr/stdout reports"
    exit 1
  fi
  resource_group="$(resource_group_name)"
  storage_account="$(storage_account_name)"
  rg_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourcegroups/${resource_group}?api-version=2021-04-01"
  storage_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourceGroups/${resource_group}/providers/Microsoft.Storage/storageAccounts/${storage_account}?api-version=2023-01-01"
  runner_save_answer "${REPORT_DIR}/resource-group-get.json" curl -fsS -H "Authorization: Bearer ${AZURE_ACCESS_TOKEN}" "${rg_url}"
  require_stage_check deploy "ARM returned an unexpected resource group name" jq -e --arg name "${resource_group}" '.name == $name' "${runner_answer}" >/dev/null
  runner_save_answer "${REPORT_DIR}/storage-account-get.json" curl -fsS -H "Authorization: Bearer ${AZURE_ACCESS_TOKEN}" "${storage_url}"
  require_stage_check deploy "ARM returned an unexpected storage account name" jq -e --arg name "${storage_account}" '.name == $name' "${runner_answer}" >/dev/null
  write_native_cli_deployment_response "${resource_group}" "${storage_account}" NativeAzurePowerShell azure-powershell az-powershell-deploy-script
  write_stage_report deploy PASS "Azure PowerShell deploy script completed successfully"
  exit 0
fi

if is_native_cli_platform; then
  log_stage deploy "deploying native Azure CLI REST script against provider=${PROVIDER:-${GLOBALSTACK_TARGET_PROVIDER}}"
  read_runner_token deploy
  runner_keep_private PLATFORM_NATIVE_STDOUT PLATFORM_NATIVE_STDERR PLATFORM_NATIVE_OUTPUTS PLATFORM_DEPLOYMENT_RESPONSE
  setup_native_cli_auth
  if ! bash "${PLATFORM_WORK_DIR}/lib/deploy.sh" >"${PLATFORM_NATIVE_STDOUT}" 2>"${PLATFORM_NATIVE_STDERR}"; then
    write_stage_report deploy FAIL "Azure CLI REST deploy script failed; see native stderr/stdout reports"
    exit 1
  fi
  resource_group="$(resource_group_name)"
  storage_account="$(storage_account_name)"
  rg_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourcegroups/${resource_group}?api-version=2021-04-01"
  storage_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourceGroups/${resource_group}/providers/Microsoft.Storage/storageAccounts/${storage_account}?api-version=2023-01-01"
  runner_save_answer "${REPORT_DIR}/resource-group-get.json" curl -fsS \
    -H "Authorization: Bearer ${AZURE_ACCESS_TOKEN}" \
    -H 'content-type: application/json' \
    "${rg_url}"
  require_stage_check deploy "ARM returned an unexpected resource group name" jq -e --arg name "${resource_group}" '.name == $name' "${runner_answer}" >/dev/null
  runner_save_answer "${REPORT_DIR}/storage-account-get.json" curl -fsS \
    -H "Authorization: Bearer ${AZURE_ACCESS_TOKEN}" \
    -H 'content-type: application/json' \
    "${storage_url}"
  require_stage_check deploy "ARM returned an unexpected storage account name" jq -e --arg name "${storage_account}" '.name == $name' "${runner_answer}" >/dev/null
  write_native_cli_deployment_response "${resource_group}" "${storage_account}"
  write_stage_report deploy PASS "Azure CLI REST deploy script completed successfully"
  exit 0
fi

log_stage deploy "deploying ARM contract against provider=${PROVIDER:-${GLOBALSTACK_TARGET_PROVIDER}}"
read_runner_token deploy

if ! jq -n \
  --slurpfile template "${PLATFORM_TEMPLATE}" \
  --slurpfile parameters "${PLATFORM_PARAMETERS}" \
  --arg location "${AZURE_LOCATION}" \
  '{
    location: $location,
    properties: {
      mode: "Incremental",
      template: $template[0],
      parameters: $parameters[0].parameters
    }
  }' > "${PLATFORM_DEPLOYMENT_BODY}"; then
  write_stage_report deploy FAIL "Could not build the ARM deployment request from the template and parameters"
  exit 1
fi

put_arm_deployment deploy "${token}"
write_stage_report deploy PASS "ARM contract deployment succeeded"
