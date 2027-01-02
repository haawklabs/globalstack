#!/usr/bin/env bash
set -euo pipefail

source /opt/globalstack/stages/bicep/common.sh

log_stage lint "validating task structure"
require_stage_check lint "Resource group name must be a nonempty string" jq -e '.parameters.resourceGroupName.value | strings | length > 0' "${BICEP_PARAMETERS}" >/dev/null
require_stage_check lint "Template must declare at least one resource" jq -e '.resources | arrays | length > 0' "${BICEP_ARM_TEMPLATE}" >/dev/null
write_stage_report lint PASS "Bicep parameters and compiled template are structurally valid"
