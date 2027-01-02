#!/usr/bin/env bash

RUNNER_TOKEN_RESPONSE=
RUNNER_REPORT_FILES=()
# Some stages unset the original to select another sign-in.
RUNNER_CLIENT_SECRET="${ARM_CLIENT_SECRET:-}"

require_stage_check() {
  local stage="$1" message="$2"
  shift 2
  if ! "$@"; then
    write_stage_report "${stage}" FAIL "${message}"
    exit 1
  fi
}

is_globalstack_provider() {
  [ "${GLOBALSTACK_TARGET_PROVIDER}" = "globalstack" ]
}

request_local_token() {
  if [ -n "${RUNNER_TOKEN_RESPONSE:-}" ] && [ -s "${RUNNER_TOKEN_RESPONSE}" ]; then
    return 0
  fi

  local temp_root report_root body
  temp_root="$(cd -- "${TMPDIR:-/tmp}" && pwd -P)" || return 1
  report_root="$(cd -- "${REPORT_DIR}" && pwd -P)" || return 1
  case "${temp_root}/" in
    "${report_root}/"*) return 1 ;;
  esac
  RUNNER_PRIVATE_DIR="$(mktemp -d "${temp_root}/globalstack-stage.XXXXXXXX")" || return 1
  RUNNER_TOKEN_RESPONSE="${RUNNER_PRIVATE_DIR}/token.json"
  trap 'finish_runner_reports' EXIT
  (umask 077; : > "${RUNNER_TOKEN_RESPONSE}") || return 1
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM

  if is_globalstack_provider; then
    body="grant_type=client_credentials&client_id=${ARM_CLIENT_ID}&client_secret=${ARM_CLIENT_SECRET:-globalstack}&scope=https%3A%2F%2Fmanagement.azure.com%2F.default"
    curl -fsS --max-time 30 --max-filesize 1048576 \
      -X POST \
      -H 'content-type: application/x-www-form-urlencoded' \
      --data "${body}" \
      "${AZURE_ENDPOINT_URL%/}/${ARM_TENANT_ID}/oauth2/v2.0/token" > "${RUNNER_TOKEN_RESPONSE}"
  else
    timeout 30 az account get-access-token \
      --resource https://management.azure.com/ \
      --subscription "${ARM_SUBSCRIPTION_ID}" \
      -o json |
      jq '{access_token: .accessToken, expires_on: .expires_on, expiresOn: .expiresOn, subscription: .subscription, tenant: .tenant, token_type: (.tokenType // "Bearer")}' \
        > "${RUNNER_TOKEN_RESPONSE}"
  fi
}

local_access_token() {
  jq -er '.access_token | strings | select(length > 0 and (test("[\\r\\n]") | not))' "${RUNNER_TOKEN_RESPONSE}"
}

read_runner_token() {
  local stage="$1"
  require_stage_check "${stage}" "Azure token request failed" request_local_token
  if ! token="$(local_access_token)"; then
    write_stage_report "${stage}" FAIL "Azure token response was invalid"
    exit 1
  fi
}

redact_runner_output() {
  head -c 16777217 | RUNNER_CLIENT_SECRET="${RUNNER_CLIENT_SECRET}" jq -Rrs --rawfile credentials "${RUNNER_TOKEN_RESPONSE}" '
    def redact($secrets):
      reduce $secrets[] as $secret (. ; split($secret) | join("[redacted]"));
    . as $output
    | [($credentials | fromjson | .access_token), env.RUNNER_CLIENT_SECRET, env.ARM_CLIENT_SECRET, env.AZURE_CLIENT_SECRET]
    | map(strings | select(length > 0 and . != "globalstack")) as $secrets
    | $output
    | if utf8bytelength > 16777216 then error("Runner report exceeds 16 MiB") else . end
    | ([try fromjson]) as $json
    | if ($json | length) > 0 then
        $json[0] | walk(if type == "string" then redact($secrets) else . end) | tojson
      else redact($secrets) | sub("\n$"; "") end
  '
}

runner_keep_private() {
  local variable report
  for variable; do
    report="${!variable}"
    RUNNER_REPORT_FILES+=("${report}")
    printf -v "${variable}" '%s/%s' "${RUNNER_PRIVATE_DIR}" "${report##*/}"
  done
}

finish_runner_reports() {
  local status=$? report raw
  for report in "${RUNNER_REPORT_FILES[@]}"; do
    raw="${RUNNER_PRIVATE_DIR}/${report##*/}"
    if [ -f "${raw}" ]; then
      redact_runner_output < "${raw}" > "${report}" || status=1
    fi
  done
  rm -rf -- "${RUNNER_PRIVATE_DIR}"
  exit "${status}"
}

runner_save_answer() {
  local report="$1"
  shift
  runner_answer="${RUNNER_PRIVATE_DIR}/answer.json"
  local status=0
  (ulimit -f 16384 && "$@") > "${runner_answer}" || status=$?
  redact_runner_output < "${runner_answer}" > "${report}" || return 1
  return "${status}"
}

runner_report_output() {
  "$@" | redact_runner_output
}

run_reported_task_command() {
  local stage="$1" status=0 token
  read_runner_token "${stage}"
  export GLOBALSTACK_TOKEN_RESPONSE_PATH="${RUNNER_TOKEN_RESPONSE}"
  export AZURE_ACCESS_TOKEN_PATH="${RUNNER_TOKEN_RESPONSE}"
  (ulimit -f 16384 && GLOBALSTACK_STAGE_COMMAND="$2" /bin/bash -lc 'cd "${GLOBALSTACK_WORK_DIR}" && eval "${GLOBALSTACK_STAGE_COMMAND}"') \
    > "${RUNNER_PRIVATE_DIR}/task.stdout" 2> "${RUNNER_PRIVATE_DIR}/task.stderr" || status=$?
  redact_runner_output < "${RUNNER_PRIVATE_DIR}/task.stdout" > "${REPORT_DIR}/${stage}-task-stdout.log" || return 1
  redact_runner_output < "${RUNNER_PRIVATE_DIR}/task.stderr" > "${REPORT_DIR}/${stage}-task-stderr.log" || return 1
  return "${status}"
}
