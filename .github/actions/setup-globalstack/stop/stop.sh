#!/usr/bin/env bash
set -uo pipefail

pid="${GLOBALSTACK_PID:-}"
log="${GLOBALSTACK_LOG_FILE:-}"
if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
  kill -TERM "$pid"
  for _ in $(seq 1 30); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  if kill -0 "$pid" 2>/dev/null; then
    echo "::warning::GlobalStack did not stop within 30 seconds and was killed."
    kill -KILL "$pid" 2>/dev/null
  fi
else
  echo "GlobalStack is not running."
fi
if [[ -n "$log" && -f "$log" ]]; then
  echo "::group::GlobalStack log"
  cat "$log"
  echo "::endgroup::"
fi
exit 0
