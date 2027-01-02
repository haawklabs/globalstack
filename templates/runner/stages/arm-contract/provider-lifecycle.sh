#!/usr/bin/env bash
set -euo pipefail

source /opt/globalstack/stages/arm-contract/common.sh

export PLATFORM_PROVIDER_LIFECYCLE_RESPONSE="${REPORT_DIR}/provider-lifecycle-response.json"
export PLATFORM_PROVIDER_LIFECYCLE_STDOUT="${REPORT_DIR}/provider-lifecycle-stdout.log"
export PLATFORM_PROVIDER_LIFECYCLE_STDERR="${REPORT_DIR}/provider-lifecycle-stderr.log"

write_provider_lifecycle_response() {
  local mode="$1"
  shift
  local operations_json
  operations_json="$(printf '%s\n' "$@" | jq -s '.')"
  jq -n \
    --arg platform "${PLATFORM_ID}" \
    --arg mode "${mode}" \
    --arg endpoint "${AZURE_ENDPOINT_URL}" \
    --argjson operations "${operations_json}" \
    '{
      platform: $platform,
      type: "GlobalStack.PlatformRunner/providerLifecycleEvidence",
      mode: $mode,
      endpoint: $endpoint,
      status: "PASS",
      operations: $operations
    }' > "${PLATFORM_PROVIDER_LIFECYCLE_RESPONSE}"
}

json_op() {
  local operation="$1"
  local status="$2"
  local detail="${3:-}"
  jq -n \
    --arg operation "${operation}" \
    --arg status "${status}" \
    --arg detail "${detail}" \
    '{operation: $operation, status: $status, detail: $detail}'
}

append_command() {
  local operation="$1"
  local code="$2"
  jq -n \
    --arg operation "${operation}" \
    --argjson exitCode "${code}" \
    '{operation: $operation, status: "PASS", exitCode: $exitCode}'
}

storage_account_url() {
  printf '%s\n' "${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourceGroups/$(resource_group_name)/providers/Microsoft.Storage/storageAccounts/$(storage_account_name)?api-version=2023-01-01"
}

resource_group_id() {
  printf '/subscriptions/%s/resourceGroups/%s\n' "${ARM_SUBSCRIPTION_ID}" "$(resource_group_name)"
}

storage_account_id() {
  printf '%s\n' "$(resource_group_id)/providers/Microsoft.Storage/storageAccounts/$(storage_account_name)"
}

resource_group_url() {
  printf '%s\n' "${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourceGroups/$(resource_group_name)?api-version=2022-09-01"
}

mutate_storage_account_tls() {
  local version="$1"
  runner_report_output curl -fsS --max-time 30 --max-filesize 16777216 \
    -X PATCH \
    -H "Authorization: Bearer ${token}" \
    -H 'content-type: application/json' \
    --data "{\"properties\":{\"minimumTlsVersion\":\"${version}\"}}" \
    "$(storage_account_url)" > "${REPORT_DIR}/provider-lifecycle-storage-account-mutate-${version}.json"
}

mutate_resource_group_tags() {
  local tag_value="$1"
  local current
  local location
  local tags
  current="$(curl -fsS --max-time 30 -H "Authorization: Bearer ${token}" "$(resource_group_url)")"
  location="$(printf '%s' "${current}" | jq -r '.location // empty')"
  if [ -z "${location}" ]; then
    location="${AZURE_LOCATION}"
  fi
  tags="$(printf '%s' "${current}" | jq --arg value "${tag_value}" '(.tags // {}) + {"globalstack-provider-lifecycle": $value}')"
  jq -n \
    --arg location "${location}" \
    --argjson tags "${tags}" \
    '{location: $location, tags: $tags}' |
    runner_report_output curl -fsS --max-time 30 \
      -X PUT \
      -H "Authorization: Bearer ${token}" \
      -H 'content-type: application/json' \
      --data @- \
      "$(resource_group_url)" > "${REPORT_DIR}/provider-lifecycle-resource-group-mutate-tags.json"
}

read_drift_value() {
  curl -fsS --max-time 30 --max-filesize 1048576 -H "Authorization: Bearer ${token}" "${drift_url}" |
    jq -ec "${drift_filter}"
}

mutate_drift_target() {
  local changed="TLS1_1"
  if [ -n "$(storage_account_name)" ]; then
    drift_url="$(storage_account_url)"
    drift_filter='.properties.minimumTlsVersion | strings | select(length > 0)'
    DRIFT_TARGET_KIND="storage-account-minimum-tls"
    DRIFT_TARGET_DETAIL="storage account minimumTlsVersion"
  else
    drift_url="$(resource_group_url)"
    drift_filter='.tags["globalstack-provider-lifecycle"] | [.]'
    DRIFT_TARGET_KIND="resource-group-tags"
    DRIFT_TARGET_DETAIL="resource group lifecycle tag"
  fi
  if ! original_drift_value="$(read_drift_value)"; then
    write_stage_report provider-lifecycle FAIL "Could not read original ${DRIFT_TARGET_DETAIL} through ARM"
    exit 1
  fi
  if [ "${DRIFT_TARGET_KIND}" = "storage-account-minimum-tls" ]; then
    if [ "${original_drift_value}" = '"TLS1_1"' ]; then
      changed="TLS1_2"
    fi
    mutate_storage_account_tls "${changed}"
  else
    if [ "${original_drift_value}" = '["drifted"]' ]; then
      mutate_resource_group_tags "changed"
    else
      mutate_resource_group_tags "drifted"
    fi
  fi
  local current
  if ! current="$(read_drift_value)" || [ "${current}" = "${original_drift_value}" ]; then
    write_stage_report provider-lifecycle FAIL "ARM did not confirm a change to ${DRIFT_TARGET_DETAIL}"
    exit 1
  fi
}

verify_drift_restored() {
  local current
  if ! current="$(read_drift_value)" || [ "${current}" != "${original_drift_value}" ]; then
    write_stage_report provider-lifecycle FAIL "Provider did not restore the original ${DRIFT_TARGET_DETAIL} through ARM"
    exit 1
  fi
}

hcl_state_address_for_resource_type() {
  local state_json_file="$1"
  local resource_type_prefix="$2"
  jq -r --arg prefix "${resource_type_prefix}@" '
    .resources[]?
    | select(.mode == "managed" and .type == "azapi_resource")
    | . as $resource
    | ($resource.module // "") as $module
    | $resource.instances[]?
    | select((.attributes.type // "") | startswith($prefix))
    | (
        (if $module == "" then "" else $module + "." end)
        + $resource.type + "." + $resource.name
        + (
            if .index_key == null then ""
            elif (.index_key | type) == "number" then "[" + (.index_key | tostring) + "]"
            else "[\"" + (.index_key | tostring) + "\"]"
            end
          )
      )
  ' "${state_json_file}" | head -n 1
}

if is_native_hcl_platform; then
  tool="$(hcl_tool)"
  log_stage provider-lifecycle "checking native HCL plan, refresh, drift, import, idempotency, and state reads with ${tool}"
  read_runner_token provider-lifecycle
  runner_keep_private PLATFORM_PROVIDER_LIFECYCLE_STDOUT PLATFORM_PROVIDER_LIFECYCLE_STDERR
  setup_native_hcl_auth
  mapfile -t vars < <(hcl_var_args)
  : > "${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}"
  : > "${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"

  set +e
  "${tool}" -chdir="${PLATFORM_WORK_DIR}/lib" plan -input=false -refresh=true -detailed-exitcode -no-color "${vars[@]}" >>"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"
  plan_code=$?
  set -e
  if [ "${plan_code}" != "0" ] && [ "${plan_code}" != "2" ]; then
    write_stage_report provider-lifecycle FAIL "${tool} refresh plan failed; see provider lifecycle stderr/stdout reports"
    exit 1
  fi

  if ! "${tool}" -chdir="${PLATFORM_WORK_DIR}/lib" apply -auto-approve -input=false -refresh=true -no-color "${vars[@]}" >>"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "${tool} idempotent apply failed; see provider lifecycle stderr/stdout reports"
    exit 1
  fi

  set +e
  "${tool}" -chdir="${PLATFORM_WORK_DIR}/lib" plan -input=false -refresh-only -detailed-exitcode -no-color "${vars[@]}" >>"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"
  refresh_code=$?
  set -e
  if [ "${refresh_code}" != "0" ] && [ "${refresh_code}" != "2" ]; then
    write_stage_report provider-lifecycle FAIL "${tool} refresh-only plan failed; see provider lifecycle stderr/stdout reports"
    exit 1
  fi

  if ! "${tool}" -chdir="${PLATFORM_WORK_DIR}/lib" state list >"${REPORT_DIR}/native-state-list.txt" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "${tool} state list failed after deploy"
    exit 1
  fi
  if ! "${tool}" -chdir="${PLATFORM_WORK_DIR}/lib" state pull >"${REPORT_DIR}/native-state.json" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "${tool} state pull failed after deploy"
    exit 1
  fi
  if ! resource_group_address="$(hcl_state_address_for_resource_type "${REPORT_DIR}/native-state.json" "Microsoft.Resources/resourceGroups")"; then
    resource_group_address=""
  fi
  if ! storage_account_address="$(hcl_state_address_for_resource_type "${REPORT_DIR}/native-state.json" "Microsoft.Storage/storageAccounts")"; then
    storage_account_address=""
  fi
  if [ -z "${resource_group_address}" ] || [ -z "${storage_account_address}" ]; then
    write_stage_report provider-lifecycle FAIL "${tool} state list is missing importable resource group or storage account resources"
    exit 1
  fi

  mutate_drift_target
  set +e
  "${tool}" -chdir="${PLATFORM_WORK_DIR}/lib" plan -input=false -refresh-only -detailed-exitcode -no-color "${vars[@]}" >>"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"
  drift_code=$?
  set -e
  if [ "${drift_code}" != "2" ]; then
    write_stage_report provider-lifecycle FAIL "${tool} drift detection plan expected exit code 2 but saw ${drift_code}"
    exit 1
  fi
  if ! "${tool}" -chdir="${PLATFORM_WORK_DIR}/lib" apply -auto-approve -input=false -refresh=true -no-color "${vars[@]}" >>"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "${tool} drift reconcile apply failed"
    exit 1
  fi

  verify_drift_restored

  import_dir="${PLATFORM_WORK_DIR}/.provider-import"
  rm -rf "${import_dir}"
  mkdir -p "${import_dir}"
  cp -R "${PLATFORM_WORK_DIR}/lib/." "${import_dir}/"
  rm -rf "${import_dir}/.terraform" "${import_dir}/terraform.tfstate" "${import_dir}/terraform.tfstate.backup"
  if ! "${tool}" -chdir="${import_dir}" init -input=false -no-color >>"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "${tool} import workspace init failed"
    exit 1
  fi
  if ! "${tool}" -chdir="${import_dir}" import -input=false -no-color "${vars[@]}" "${resource_group_address}" "$(resource_group_id)" >>"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "${tool} import of resource group failed"
    exit 1
  fi
  if ! "${tool}" -chdir="${import_dir}" import -input=false -no-color "${vars[@]}" "${storage_account_address}" "$(storage_account_id)" >>"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "${tool} import of storage account failed"
    exit 1
  fi
  if ! "${tool}" -chdir="${import_dir}" state list >"${REPORT_DIR}/native-import-state-list.txt" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "${tool} imported state list failed"
    exit 1
  fi
  if ! grep -Fxq "${resource_group_address}" "${REPORT_DIR}/native-import-state-list.txt" || ! grep -Fxq "${storage_account_address}" "${REPORT_DIR}/native-import-state-list.txt"; then
    write_stage_report provider-lifecycle FAIL "${tool} imported state is missing expected resources"
    exit 1
  fi

  write_provider_lifecycle_response "NativeHclProviderLifecycle" \
    "$(append_command "${tool}-plan-refresh" "${plan_code}")" \
    "$(json_op "${tool}-apply-idempotent" PASS "apply with refresh=true completed")" \
    "$(append_command "${tool}-plan-refresh-only" "${refresh_code}")" \
    "$(json_op "${tool}-state-list" PASS "state file contains deployed resources")" \
    "$(append_command "${tool}-plan-drift-refresh-only" "${drift_code}")" \
    "$(json_op "${tool}-apply-drift-reconcile" PASS "${DRIFT_TARGET_DETAIL} was reconciled")" \
    "$(json_op "${tool}-import-resource-group" PASS "resource group import completed in a clean workspace at ${resource_group_address}")" \
    "$(json_op "${tool}-import-storage-account" PASS "storage account import completed in a clean workspace at ${storage_account_address}")" \
    "$(json_op "${tool}-import-state-list" PASS "import workspace state contains both resources")"
  write_stage_report provider-lifecycle PASS "${tool} provider lifecycle evidence passed"
  exit 0
fi

if is_native_pulumi_platform; then
  log_stage provider-lifecycle "checking Pulumi preview, refresh, drift reconcile, idempotent up, and stack export"
  read_runner_token provider-lifecycle
  runner_keep_private PLATFORM_PROVIDER_LIFECYCLE_STDOUT PLATFORM_PROVIDER_LIFECYCLE_STDERR
  setup_native_pulumi_auth
  : > "${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}"
  : > "${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"

  if ! pulumi_login_local >"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}" \
    || ! pulumi_select_or_init_stack >>"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}" \
    || ! pulumi_configure_stack >>"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "Pulumi stack setup failed; see provider lifecycle reports"
    exit 1
  fi

  if ! pulumi -C "${PLATFORM_WORK_DIR}" preview --diff --non-interactive >>"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "pulumi preview --diff failed"
    exit 1
  fi
  if ! pulumi -C "${PLATFORM_WORK_DIR}" refresh --yes --skip-preview --non-interactive >>"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "pulumi refresh failed"
    exit 1
  fi
  if ! pulumi -C "${PLATFORM_WORK_DIR}" up --yes --skip-preview --non-interactive --expect-no-changes >>"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "pulumi idempotent up failed"
    exit 1
  fi
  if ! pulumi -C "${PLATFORM_WORK_DIR}" stack export >"${REPORT_DIR}/pulumi-stack-export.json" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "pulumi stack export failed"
    exit 1
  fi

  mutate_drift_target
  if ! pulumi -C "${PLATFORM_WORK_DIR}" preview --diff --refresh --non-interactive >>"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "pulumi drift preview --diff --refresh failed"
    exit 1
  fi
  if ! pulumi -C "${PLATFORM_WORK_DIR}" up --yes --refresh --skip-preview --non-interactive >>"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "pulumi drift reconcile up failed"
    exit 1
  fi
  verify_drift_restored
  if ! pulumi -C "${PLATFORM_WORK_DIR}" stack export >"${REPORT_DIR}/pulumi-stack-export-post-drift.json" 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "pulumi post-drift stack export failed"
    exit 1
  fi

  write_provider_lifecycle_response "NativePulumiProviderLifecycle" \
    "$(json_op pulumi-preview-diff PASS "preview/diff completed")" \
    "$(json_op pulumi-refresh PASS "refresh completed")" \
    "$(json_op pulumi-up-idempotent PASS "second up completed")" \
    "$(json_op pulumi-stack-export PASS "stack export completed")" \
    "$(json_op pulumi-preview-drift-diff PASS "preview with refresh captured out-of-band drift on ${DRIFT_TARGET_KIND}")" \
    "$(json_op pulumi-up-drift-reconcile PASS "${DRIFT_TARGET_DETAIL} was reconciled")" \
    "$(json_op pulumi-stack-export-post-drift PASS "post-drift stack export completed")"
  write_stage_report provider-lifecycle PASS "Pulumi provider lifecycle evidence passed"
  exit 0
fi

if is_native_ansible_platform; then
  log_stage provider-lifecycle "checking Ansible Azure module idempotency and read-after-apply behavior"
  read_runner_token provider-lifecycle
  runner_keep_private PLATFORM_PROVIDER_LIFECYCLE_STDOUT PLATFORM_PROVIDER_LIFECYCLE_STDERR
  setup_native_ansible_auth
  : > "${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}"
  : > "${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"

  resource_group="$(resource_group_name)"
  storage_account="$(storage_account_name)"
  idempotency_playbook="${PLATFORM_WORK_DIR}/.globalstack-ansible-provider-lifecycle.yml"
  cat > "${idempotency_playbook}" <<YAML
---
- name: GlobalStack Azure Ansible provider lifecycle check
  hosts: localhost
  gather_facts: false
  collections:
    - azure.azcollection
  tasks:
    - name: Re-apply storage account through azure_rm_resource
      azure_rm_resource:
        resource_group: "${resource_group}"
        provider: Storage
        resource_type: storageAccounts
        resource_name: "${storage_account}"
        api_version: "2023-01-01"
        polling_timeout: 60
        polling_interval: 1
        auth_source: env
        body:
          location: "${AZURE_LOCATION}"
          kind: StorageV2
          sku:
            name: Standard_LRS
          properties:
            accessTier: Hot
            allowBlobPublicAccess: false
            minimumTlsVersion: TLS1_2
            supportsHttpsTrafficOnly: true
YAML

  if ! ansible-playbook -i "$(ansible_inventory_path)" "${idempotency_playbook}" >"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "Ansible storage account idempotency playbook failed; see provider lifecycle reports"
    exit 1
  fi

  rg_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourcegroups/${resource_group}?api-version=2021-04-01"
  storage_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourceGroups/${resource_group}/providers/Microsoft.Storage/storageAccounts/${storage_account}?api-version=2023-01-01"
  runner_report_output curl -fsS -H "Authorization: Bearer ${token}" -H 'content-type: application/json' "${rg_url}" > "${REPORT_DIR}/provider-lifecycle-resource-group-get.json"
  runner_report_output curl -fsS -H "Authorization: Bearer ${token}" -H 'content-type: application/json' "${storage_url}" > "${REPORT_DIR}/provider-lifecycle-storage-account-get.json"

  write_provider_lifecycle_response "NativeAnsibleProviderLifecycle" \
    "$(json_op ansible-azure-resource-idempotent PASS "storage account re-apply completed through azure_rm_resource")" \
    "$(json_op arm-read-resource-group PASS "resource group remains queryable")" \
    "$(json_op arm-read-storage-account PASS "storage account remains queryable")"
  write_stage_report provider-lifecycle PASS "Ansible provider lifecycle evidence passed"
  exit 0
fi

if is_native_azd_platform; then
  log_stage provider-lifecycle "checking azd idempotency and read-after-write behavior"
  read_runner_token provider-lifecycle
  runner_keep_private PLATFORM_PROVIDER_LIFECYCLE_STDOUT PLATFORM_PROVIDER_LIFECYCLE_STDERR
  if ! { setup_native_azd && run_azd up --no-prompt; } >"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "second azd up failed; see provider lifecycle reports"
    exit 1
  fi
  resource_group="$(resource_group_name)"
  storage_account="$(storage_account_name)"
  rg_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourcegroups/${resource_group}?api-version=2021-04-01"
  storage_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourceGroups/${resource_group}/providers/Microsoft.Storage/storageAccounts/${storage_account}?api-version=2023-01-01"
  runner_save_answer "${REPORT_DIR}/provider-lifecycle-resource-group-get.json" curl -fsS -H "Authorization: Bearer ${AZURE_ACCESS_TOKEN}" "${rg_url}"
  require_stage_check provider-lifecycle "ARM returned an unexpected resource group name" jq -e --arg name "${resource_group}" '.name == $name' "${runner_answer}" >/dev/null
  runner_save_answer "${REPORT_DIR}/provider-lifecycle-storage-account-get.json" curl -fsS -H "Authorization: Bearer ${AZURE_ACCESS_TOKEN}" "${storage_url}"
  require_stage_check provider-lifecycle "ARM returned an unexpected storage account name" jq -e --arg name "${storage_account}" '.name == $name' "${runner_answer}" >/dev/null
  if [ "$(run_azd env get-value AZURE_STORAGE_ACCOUNT 2>>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}")" != "${storage_account}" ]; then
    write_stage_report provider-lifecycle FAIL "azd did not record the storage account output"
    exit 1
  fi
  write_provider_lifecycle_response "NativeAzureDeveloperCliLifecycle" \
    "$(json_op azd-idempotent-up PASS "second azd up completed")" \
    "$(json_op azd-read-resource-group PASS "resource group remains queryable")" \
    "$(json_op azd-read-storage-account PASS "storage account remains queryable")" \
    "$(json_op azd-env-output PASS "azd recorded the deployment output in its environment")"
  write_stage_report provider-lifecycle PASS "azd provider lifecycle evidence passed"
  exit 0
fi

if is_native_powershell_platform; then
  log_stage provider-lifecycle "checking Azure PowerShell idempotency and read-after-write behavior"
  read_runner_token provider-lifecycle
  runner_keep_private PLATFORM_PROVIDER_LIFECYCLE_STDOUT PLATFORM_PROVIDER_LIFECYCLE_STDERR
  setup_native_cli_auth
  group_result="${REPORT_DIR}/provider-lifecycle-powershell-group.txt"
  account_result="${REPORT_DIR}/provider-lifecycle-powershell-account.txt"
  runner_keep_private group_result account_result
  if ! run_powershell "& ./lib/deploy.ps1; (Get-AzResourceGroup -Name \$env:GLOBALSTACK_RESOURCE_GROUP_NAME).ResourceGroupName | Set-Content '${group_result}'; (Get-AzStorageAccount -ResourceGroupName \$env:GLOBALSTACK_RESOURCE_GROUP_NAME -Name \$env:GLOBALSTACK_STORAGE_ACCOUNT_NAME).StorageAccountName | Set-Content '${account_result}'" \
    >"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "Azure PowerShell idempotent deploy script failed; see provider lifecycle reports"
    exit 1
  fi
  resource_group="$(resource_group_name)"
  storage_account="$(storage_account_name)"
  rg_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourcegroups/${resource_group}?api-version=2021-04-01"
  storage_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourceGroups/${resource_group}/providers/Microsoft.Storage/storageAccounts/${storage_account}?api-version=2023-01-01"
  runner_save_answer "${REPORT_DIR}/provider-lifecycle-resource-group-get.json" curl -fsS -H "Authorization: Bearer ${AZURE_ACCESS_TOKEN}" "${rg_url}"
  require_stage_check provider-lifecycle "ARM returned an unexpected resource group name" jq -e --arg name "${resource_group}" '.name == $name' "${runner_answer}" >/dev/null
  runner_save_answer "${REPORT_DIR}/provider-lifecycle-storage-account-get.json" curl -fsS -H "Authorization: Bearer ${AZURE_ACCESS_TOKEN}" "${storage_url}"
  require_stage_check provider-lifecycle "ARM returned an unexpected storage account name" jq -e --arg name "${storage_account}" '.name == $name' "${runner_answer}" >/dev/null
  if [ "$(tr -d '\r\n' < "${group_result}")" != "${resource_group}" ] \
    || [ "$(tr -d '\r\n' < "${account_result}")" != "${storage_account}" ]; then
    write_stage_report provider-lifecycle FAIL "Azure PowerShell did not read back the deployed resources"
    exit 1
  fi
  write_provider_lifecycle_response "NativeAzurePowerShellLifecycle" \
    "$(json_op azure-powershell-idempotent-deploy PASS "second deploy script run completed")" \
    "$(json_op azure-powershell-read-resource-group PASS "Get-AzResourceGroup returns the resource group")" \
    "$(json_op azure-powershell-read-storage-account PASS "Get-AzStorageAccount returns the storage account")"
  write_stage_report provider-lifecycle PASS "Azure PowerShell provider lifecycle evidence passed"
  exit 0
fi

if is_native_cli_platform; then
  log_stage provider-lifecycle "checking Azure CLI REST idempotency and read-after-write behavior"
  read_runner_token provider-lifecycle
  runner_keep_private PLATFORM_PROVIDER_LIFECYCLE_STDOUT PLATFORM_PROVIDER_LIFECYCLE_STDERR
  setup_native_cli_auth
  : > "${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}"
  : > "${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"

  if ! bash "${PLATFORM_WORK_DIR}/lib/deploy.sh" >"${PLATFORM_PROVIDER_LIFECYCLE_STDOUT}" 2>"${PLATFORM_PROVIDER_LIFECYCLE_STDERR}"; then
    write_stage_report provider-lifecycle FAIL "Azure CLI REST idempotent deploy script failed; see provider lifecycle reports"
    exit 1
  fi

  resource_group="$(resource_group_name)"
  storage_account="$(storage_account_name)"
  rg_url="${ARM_ENDPOINT%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourcegroups/${resource_group}?api-version=2021-04-01"
  storage_url="${ARM_ENDPOINT%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourceGroups/${resource_group}/providers/Microsoft.Storage/storageAccounts/${storage_account}?api-version=2023-01-01"
  runner_report_output az rest \
    --method get \
    --url "${rg_url}" \
    --headers "Authorization=Bearer ${AZURE_ACCESS_TOKEN}" \
    --skip-authorization-header \
    -o json > "${REPORT_DIR}/provider-lifecycle-resource-group-get.json"
  runner_report_output az rest \
    --method get \
    --url "${storage_url}" \
    --headers "Authorization=Bearer ${AZURE_ACCESS_TOKEN}" \
    --skip-authorization-header \
    -o json > "${REPORT_DIR}/provider-lifecycle-storage-account-get.json"

  write_provider_lifecycle_response "NativeAzureCliRestLifecycle" \
    "$(json_op azure-cli-rest-idempotent-deploy PASS "second az rest deployment completed")" \
    "$(json_op azure-cli-rest-read-resource-group PASS "resource group remains queryable through az rest")" \
    "$(json_op azure-cli-rest-read-storage-account PASS "storage account remains queryable through az rest")"
  write_stage_report provider-lifecycle PASS "Azure CLI REST provider lifecycle evidence passed"
  exit 0
fi

log_stage provider-lifecycle "checking ARM contract redeploy and read behavior"
read_runner_token provider-lifecycle
put_arm_deployment provider-lifecycle "${token}"
cp "${PLATFORM_DEPLOYMENT_RESPONSE}" "${REPORT_DIR}/provider-lifecycle-redeploy-response.json"
runner_report_output az rest \
  --method get \
  --url "$(arm_deployment_url)" \
  --headers "Authorization=Bearer ${token}" \
  --skip-authorization-header \
  -o json > "${REPORT_DIR}/provider-lifecycle-deployment-get.json"

write_provider_lifecycle_response "ArmTemplateProviderLifecycle" \
  "$(json_op arm-redeploy-idempotent PASS "same template redeploy succeeded")" \
  "$(json_op arm-deployment-get PASS "deployment read succeeded")"
write_stage_report provider-lifecycle PASS "ARM provider lifecycle evidence passed"
