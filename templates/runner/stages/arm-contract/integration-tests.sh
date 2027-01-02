#!/usr/bin/env bash
set -euo pipefail

source /opt/globalstack/stages/arm-contract/common.sh

log_stage integration-tests "verifying deployed resource group and outputs"
read_runner_token integration-tests
resource_group="$(resource_group_name)"
rg_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/resourcegroups/${resource_group}?api-version=2021-04-01"

require_stage_check integration-tests "Could not read deployed resource group through ARM" runner_save_answer "${REPORT_DIR}/resource-group-get.json" curl -fsS --max-time 30 --max-filesize 16777216 \
  -H "Authorization: Bearer ${token}" \
  -H 'content-type: application/json' \
  "${rg_url}"

require_stage_check integration-tests "ARM returned an unexpected resource group name" jq -e --arg name "${resource_group}" '.name == $name' "${runner_answer}" >/dev/null
require_stage_check integration-tests "ARM deployment outputs must be an object" jq -e '.properties.outputs | type == "object"' "${PLATFORM_DEPLOYMENT_RESPONSE}" >/dev/null
jq '.properties.outputs' "${PLATFORM_DEPLOYMENT_RESPONSE}" > "${PLATFORM_NATIVE_OUTPUTS}"
run_task_stage_command integration-tests
write_stage_report integration-tests PASS "Deployment is queryable through Azure-shaped ARM reads"
