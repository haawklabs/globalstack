#!/usr/bin/env bash
set -euo pipefail

fail() { echo "::error::$1"; exit 1; }
flag() { [[ "$2" == true || "$2" == false ]] || fail "Input $1 must be true or false."; }

version="${INPUT_VERSION:-}"
port="${INPUT_PORT:-4770}"
wait_seconds="${INPUT_WAIT_SECONDS:-60}"
install="${INPUT_INSTALL:-true}"
random_ports="${INPUT_RANDOM_PORTS:-false}"
tls="${INPUT_TLS:-false}"
flag install "$install"; flag random-ports "$random_ports"; flag tls "$tls"
[[ "$port" =~ ^[0-9]{1,5}$ ]] && (( port >= 1 && port <= 65535 )) || fail "Input port must be a number from 1 to 65535."
[[ "$wait_seconds" =~ ^[0-9]{1,4}$ ]] || fail "Input wait-seconds must be a number of seconds."

if [[ "$install" == true ]]; then
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || fail "Input version must be an exact version such as 0.1.4."
  npm install --global --ignore-scripts --no-audit --no-fund "globalstack-azure@$version"
fi
command -v globalstack >/dev/null || fail "The globalstack command is not on PATH."

log="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/globalstack.log"
endpoint="http://127.0.0.1:$port"
args=(start --port "$port")
[[ "$random_ports" == true ]] && args+=(--random-ports)
[[ "$tls" == true ]] && args+=(--tls)

nohup globalstack "${args[@]}" >"$log" 2>&1 &
pid=$!

deadline=$(( SECONDS + wait_seconds ))
until globalstack status --endpoint "$endpoint" >/dev/null 2>&1; do
  if ! kill -0 "$pid" 2>/dev/null; then
    cat "$log"
    fail "GlobalStack stopped while starting."
  fi
  if (( SECONDS >= deadline )); then
    kill "$pid" 2>/dev/null || true
    cat "$log"
    fail "GlobalStack did not answer at $endpoint within $wait_seconds seconds."
  fi
  sleep 1
done
# Another process answering on the port would pass the check above.
kill -0 "$pid" 2>/dev/null || { cat "$log"; fail "GlobalStack stopped while starting. Port $port may be in use."; }
globalstack status --endpoint "$endpoint"

{
  echo "GLOBALSTACK_PID=$pid"
  echo "GLOBALSTACK_LOG_FILE=$log"
} >>"$GITHUB_ENV"
exported=0
while IFS= read -r line; do
  [[ "$line" =~ ^export\ ([A-Z_][A-Z0-9_]*)=\'([^\']*)\'$ ]] || continue
  printf '%s=%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" >>"$GITHUB_ENV"
  exported=$(( exported + 1 ))
done < <(globalstack env --endpoint "$endpoint")
(( exported > 0 )) || fail "globalstack env printed no variables."

{
  echo "endpoint=$endpoint"
  echo "pid=$pid"
  echo "log-file=$log"
} >>"$GITHUB_OUTPUT"
echo "Exported $exported variables. The emulator log is $log."
