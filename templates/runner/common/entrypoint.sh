#!/usr/bin/env bash
set -uo pipefail

ROOT="/workspace"
TASK_DIR="${LOCAL_TASK_PATH:-/workspace/task}"
STAGE_SCOPE="${PIPELINE_STAGE_SCOPE:-local-only}"
PLATFORM_ID="${PLATFORM_ID:-unknown}"
REPORT_DIR="${GLOBALSTACK_REPORT_DIR:-/workspace/reports}"
WORK_DIR="${GLOBALSTACK_WORK_DIR:-/workspace/work}"
export TASK_DIR REPORT_DIR WORK_DIR

log() {
  echo "[$(date -u '+%H:%M:%S')] $*"
}

log_stage_failure() {
  local stage="$1" status="$2" file token_file=/dev/null
  local -a files=("${REPORT_DIR}/stage-${stage}.json")
  log "[ERROR] Stage failed: ${stage} (exit ${status})"
  file="${REPORT_DIR}/stage-${stage}.json"
  if ! jq -e '.status == "FAIL"' "${file}" >/dev/null 2>&1; then
    jq -n --arg platform "${PLATFORM_ID}" --arg stage "${stage}" --argjson exitCode "${status}" '
      {platform: $platform, stage: $stage, status: "FAIL", message: "Stage command exited with code \($exitCode)."}
    ' > "${file}"
    cp -- "${file}" "${REPORT_DIR}/lifecycle-report.json"
  fi
  if [ -f "${REPORT_DIR}/token-response.json" ]; then
    token_file="${REPORT_DIR}/token-response.json"
  fi
  if [ "${stage}" = deploy ]; then
    files+=("${REPORT_DIR}/deployment-response.json")
  fi
  for file in "${files[@]}"; do
    [ -s "${file}" ] || continue
    jq -c --rawfile token "${token_file}" '
      def redact:
        reduce [($token | try (fromjson | .access_token) catch null), env.ARM_CLIENT_SECRET, env.AZURE_CLIENT_SECRET][] as $secret
          (. ; if ($secret | type) == "string" and ($secret | length) > 0 and $secret != "globalstack"
               then split($secret) | join("[redacted]") else . end);
      if .status == "FAIL" then {message}
      else (.error // .properties.error // empty) | {code, message}
      end
      | with_entries(select(.value | type == "string") | .value |= (redact | .[:2048]))
      | select(length > 0)
    ' "${file}" 2>/dev/null
  done
  rm -f -- "${REPORT_DIR}/token-response.json"
}

source /opt/globalstack/globalstack-azure.sh

log "GlobalStack Azure runner starting: platform=${PLATFORM_ID} scope=${STAGE_SCOPE}"
log "Task path: ${TASK_DIR}"
log "Report path: ${REPORT_DIR}"

if [ ! -d "${TASK_DIR}" ]; then
  log "[ERROR] Task path does not exist: ${TASK_DIR}"
  exit 1
fi

setup_globalstack_azure_env
mkdir -p "${REPORT_DIR}" "${WORK_DIR}"

if [ "${STAGE_SCOPE}" != "local-only" ]; then
  if [ "${GLOBALSTACK_TARGET_PROVIDER}" = "globalstack" ]; then
    wait_for_globalstack_azure
  else
    log "provider=Azure selected, skipping GlobalStack readiness wait."
  fi
  stage_family="arm-contract"
  if [ "${PLATFORM_ID}" = "azure-bicep" ]; then
    stage_family="bicep"
  fi

  read -r -a stages <<< "${PIPELINE_STAGES:-build lint unit-tests deploy provider-lifecycle integration-tests destroy}"
  rm -f -- "${REPORT_DIR}/token-response.json" || exit 1
  for stage in "${stages[@]}"; do
    if [[ ! "${stage}" =~ ^[a-z]+(-[a-z]+)*$ ]]; then
      log "[ERROR] Invalid stage name"
      exit 1
    fi
    stage_script="/opt/globalstack/stages/${stage_family}/${stage}.sh"
    if [ ! -x "${stage_script}" ]; then
      log "[ERROR] Missing executable stage script: ${stage_script}"
      exit 1
    fi
    rm -f -- "${REPORT_DIR}/stage-${stage}.json" || exit 1
    if [ "${stage}" = deploy ]; then
      rm -f -- "${REPORT_DIR}/deployment-response.json" || exit 1
    fi
    log "Running stage: ${stage}"
    "${stage_script}" || {
      log_stage_failure "${stage}" "$?"
      exit 1
    }
  done
  log "${PLATFORM_ID} lifecycle completed."
  exit 0
else
  log "local-only scope selected, skipping GlobalStack readiness wait."
fi

log "Tool versions:"
command -v az >/dev/null 2>&1 && az version --output json | head -40 || true
command -v terraform >/dev/null 2>&1 && terraform version || true
command -v tofu >/dev/null 2>&1 && tofu version || true
command -v pulumi >/dev/null 2>&1 && pulumi version || true
command -v ansible-playbook >/dev/null 2>&1 && ansible-playbook --version | head -5 || true

log "Runner smoke completed."
exit 0
