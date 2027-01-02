#!/usr/bin/env bash
set -euo pipefail

source /opt/globalstack/stages/bicep/common.sh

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
redact_runner_output < "${RUNNER_PRIVATE_DIR}/cleanup.json" > "${BICEP_CLEANUP_RESPONSE}"

case "${status}" in
  200|202|204)
    write_stage_report destroy PASS "Resource group cleanup returned HTTP ${status}"
    ;;
  *)
    write_stage_report destroy FAIL "Resource group cleanup returned HTTP ${status}"
    exit 1
    ;;
esac
