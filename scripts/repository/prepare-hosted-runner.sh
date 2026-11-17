#!/usr/bin/env bash
set -euo pipefail

phase="${1:-prepare}"
dry_run="${2:-}"
if [[ "$phase" != prepare && "$phase" != finalize ]] || [[ -n "$dry_run" && "$dry_run" != --dry-run ]]; then
  echo 'Usage: prepare-hosted-runner.sh [prepare|finalize] [--dry-run]' >&2
  exit 1
fi
# These SDKs belong to a disposable hosted runner. Never clean an operator VM.
if [[ "${GITHUB_ACTIONS:-}" != true || "${RUNNER_ENVIRONMENT:-}" != github-hosted || "${RUNNER_OS:-}" != Linux ]]; then
  echo 'Cleanup requires a disposable GitHub-hosted Linux runner.' >&2
  exit 1
fi
if [[ "${RUNNER_TOOL_CACHE:-}" != /opt/hostedtoolcache ]]; then
  echo 'Unexpected hosted tool-cache location.' >&2
  exit 1
fi
if [[ "${RUNNER_TEMP:-}" != /home/runner/work/_temp || -L "$RUNNER_TEMP" ]]; then
  echo 'Unexpected hosted temporary directory.' >&2
  exit 1
fi
run() {
  if [[ "$dry_run" == --dry-run ]]; then
    printf 'Dry run:'
    printf ' %q' "$@"
    printf '\n'
  else
    timeout --kill-after=10s 120s "$@"
  fi
}

if [[ "$phase" == prepare ]]; then
  run sudo rm -rf -- /usr/local/lib/android /usr/share/dotnet /opt/ghc /usr/local/.ghcup \
    /usr/local/share/boost /usr/share/swift /usr/local/share/powershell /opt/az
  # Node and Python remain available. Static analysis runs in separate jobs.
  run sudo find /opt/hostedtoolcache -mindepth 1 -maxdepth 1 ! -name node ! -name Python -exec rm -rf -- '{}' +
else
  # The experiment normally removes its own containers. Recover owned leftovers
  # after a failed test before pruning unused Docker data on this disposable VM.
  if [[ "$dry_run" == --dry-run ]]; then
    printf 'Dry run: remove remaining containers named gs-*\n'
  else
    owned="$(timeout --kill-after=5s 30s docker ps -aq --filter 'name=^/gs-')"
    if [[ -n "$owned" ]]; then
      while IFS= read -r container; do
        [[ "$container" =~ ^[a-f0-9]{12,64}$ ]] || exit 1
        run docker rm -f "$container"
      done <<< "$owned"
    fi
  fi
  # Evidence upload precedes this step. Keep checkout contents, npm caches and
  # unrelated runner temporary paths available to action post-job hooks.
  run rm -rf -- "$RUNNER_TEMP/claims-reproduction" "$RUNNER_TEMP/globalstack-ci"
fi
run docker system prune --all --force --volumes
run docker volume prune --all --force
run df -h .
