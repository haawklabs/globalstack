#!/usr/bin/env bash
set -euo pipefail

source /opt/globalstack/stages/bicep/common.sh

log_stage deploy "deploying compiled ARM template against provider=${PROVIDER:-${GLOBALSTACK_TARGET_PROVIDER}}"
read_runner_token deploy

jq -n \
  --slurpfile template "${BICEP_ARM_TEMPLATE}" \
  --slurpfile parameters "${BICEP_PARAMETERS}" \
  --arg location "${AZURE_LOCATION}" \
  '{
    location: $location,
    properties: {
      mode: "Incremental",
      template: $template[0],
      parameters: $parameters[0].parameters
    }
  }' > "${BICEP_DEPLOYMENT_BODY}"

deploy_url="${AZURE_ENDPOINT_URL%/}/subscriptions/${ARM_SUBSCRIPTION_ID}/providers/Microsoft.Resources/deployments/bicep-runner-smoke?api-version=2022-09-01"
runner_save_answer "${BICEP_DEPLOYMENT_RESPONSE}" az rest \
  --method put \
  --url "${deploy_url}" \
  --body "@${BICEP_DEPLOYMENT_BODY}" \
  --headers 'content-type=application/json' "Authorization=Bearer ${token}" \
  --skip-authorization-header \
  -o json

require_stage_check deploy "ARM deployment did not report Succeeded" jq -e '.properties.provisioningState == "Succeeded"' "${runner_answer}" >/dev/null
require_stage_check deploy "ARM deployment response is missing GlobalStack deployment steps" jq -e '(.properties.globalstackDeploymentSteps | length) > 0' "${runner_answer}" >/dev/null
write_stage_report deploy PASS "Bicep deployment succeeded"
