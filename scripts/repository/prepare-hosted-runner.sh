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
cleanup_failed=0
command_timeout=120s
# Preinstalled SDKs contain many small files on some hosted images.
if [[ "$phase" == prepare ]]; then command_timeout=300s; fi
run() {
  if [[ "$dry_run" == --dry-run ]]; then
    printf 'Dry run:'
    printf ' %q' "$@"
    printf '\n'
  else
    if timeout --kill-after=10s "$command_timeout" "$@"; then
      return 0
    else
      status=$?
      printf 'Cleanup command failed (%s): %s\n' "$status" "$1" >&2
      cleanup_failed=1
    fi
  fi
}

run df -h .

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
    owned=''
    if ! owned="$(timeout --kill-after=5s 30s docker ps -aq --filter 'name=^/gs-')"; then
      echo 'Could not enumerate owned containers; continuing independent cleanup.' >&2
      cleanup_failed=1
      owned=''
    fi
    if [[ -n "$owned" ]]; then
      while IFS= read -r container; do
        if [[ "$container" =~ ^[a-f0-9]{12,64}$ ]]; then
          run docker rm -f "$container"
        else
          echo 'Invalid owned container ID; skipping it.' >&2
          cleanup_failed=1
        fi
      done <<< "$owned"
    fi
  fi
  # Evidence upload precedes this step. Keep checkout contents, npm caches and
  # unrelated runner temporary paths available to action post-job hooks.
  run rm -rf -- "$RUNNER_TEMP/globalstack-ci"
fi
run docker system prune --all --force --volumes
run docker volume prune --all --force
run df -h .
# A slow hosted image can time out a removal; the job only needs enough free space to run.
if [[ "$phase" == prepare && "$cleanup_failed" == 1 && "$dry_run" != --dry-run ]]; then
  available_gb=$(df --output=avail -BG . | tail -1 | tr -dc 0-9)
  if (( available_gb >= ${GLOBALSTACK_CI_MIN_FREE_GB:-10} )); then
    echo "Cleanup was incomplete; continuing with ${available_gb} GB free." >&2
    exit 0
  fi
fi
exit "$cleanup_failed"
