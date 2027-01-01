# Sourced. Reads the network state Docker reports, so a dropped network option fails the run.
require_isolated_network() {
  local state
  state=$(docker network inspect -f '{{.Internal}} {{index .Options "com.docker.network.bridge.gateway_mode_ipv4"}}' "$1") || return 1
  [ "$state" = 'true isolated' ] || { echo "Network $1 is not internal with an isolated gateway." >&2; return 1; }
}

require_only_network() {
  local attached
  attached=$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "$1") || return 1
  [ "$attached" = "$2 " ] || { echo "Container $1 must be attached to $2 only, found: $attached" >&2; return 1; }
}

# require_members <network> <container...>: no other container, running or not, is on the network.
require_members() {
  local network=$1 found; shift
  found=$(docker ps -a --filter "network=$network" --format '{{.Names}}' | sort | xargs) || return 1
  [ "$found" = "$(printf '%s\n' "$@" | sort | xargs)" ] || { echo "Network $network must hold exactly $*, found: $found" >&2; return 1; }
}

# Keep teardown on its own budget when the workload has exhausted its deadline.
docker() {
  local limit=${docker_seconds:-30} remaining pending= status=0
  if [ -n "${GSC_DEADLINE:-}" ]; then
    remaining=$((GSC_DEADLINE - EPOCHSECONDS))
    [ "$remaining" -gt 0 ] || return 124
    if [ "$remaining" -lt "$limit" ]; then limit=$remaining; fi
  fi
  case "$1 ${2:-}" in
    'network create'|'network connect'|run\ *|create\ *|start\ *|build\ *|pull\ *)
      if [ -n "${operations:-}" ]; then
        pending=$(mktemp "$operations/pending.XXXXXX") || return 70
      fi ;;
  esac
  timeout --foreground --kill-after=2s "${limit}s" docker "$@" || status=$?
  if [ -n "$pending" ] && [ "$status" -lt 124 ]; then
    rm -f "$pending" || return 70
  fi
  return "$status"
}

inventory() {
  local kind=$1 owner=$2
  shift 2
  docker "$kind" ls "$@" -q --filter "label=$owner"
}

cleanup_owned() {
  local kind ids id failed=0 docker_seconds=5
  local GSC_DEADLINE=${GSC_CLEANUP_DEADLINE:-$((EPOCHSECONDS + 30))}
  local all=()
  for kind in container network; do
    all=()
    if [ "$kind" = container ]; then all=(-a); fi
    ids=$(inventory "$kind" "$1" "${all[@]}") || { failed=1; continue; }
    for id in $ids; do
      if [ "$kind" = container ]; then
        docker "$kind" rm -f "$id" >/dev/null 2>&1 || failed=1
      else
        docker "$kind" rm "$id" >/dev/null 2>&1 || failed=1
      fi
    done
    ids=$(inventory "$kind" "$1" "${all[@]}") && [ -z "$ids" ] || failed=1
  done
  # The daemon can still complete a request whose CLI was interrupted.
  if [ -n "${operations:-}" ]; then
    ids=$(find "$operations" -name 'pending.*' -print -quit) && [ -z "$ids" ] || failed=1
  fi
  return "$failed"
}

cancel_workers() {
  local pid active=()
  mapfile -t active < <(jobs -pr)
  for pid in "${active[@]}"; do kill -TERM -- "-$pid" 2>/dev/null || true; done
  if [ "${#active[@]}" -gt 0 ]; then sleep 3; fi
  for pid in "${active[@]}"; do kill -KILL -- "-$pid" 2>/dev/null || true; done
  for pid in "${active[@]}"; do wait "$pid" 2>/dev/null || true; done
}

same_image() {
  local actual
  actual=$(docker inspect -f '{{.Image}}' "$1") && [ "$actual" = "$2" ]
}

finish_evidence() {
  local status=$1 work_dir=$2 output=$3 staged=$4
  rm -rf -- "$work_dir" || status=1
  if [ -n "$staged" ]; then
    if [ "$status" -eq 0 ] && mv -fT -- "$staged" "$output"; then return 0; fi
    rm -f -- "$staged"
    return 1
  fi
  return "$status"
}

service_limits=(--log-driver none --read-only --tmpfs /tmp:rw,noexec,nosuid,nodev,size=16m
  --cap-drop ALL --security-opt no-new-privileges --memory 512m --memory-swap 512m --cpus 1 --pids-limit 256)

client_limits=(--user 65534:65534 --read-only --tmpfs /tmp:rw,nosuid,nodev,size=128m,mode=1777
  --cap-drop ALL --security-opt no-new-privileges --memory 768m --memory-swap 768m --cpus 1 --pids-limit 128 --no-healthcheck --log-driver none)

require_client_limits() {
  docker inspect "$1" | jq -e --arg network "$2" --arg kit "$3" --arg fixtures "$4" --arg ca "$5" '
    length == 1 and (.[0] |
      .Config.User == "65534:65534" and .Config.Healthcheck.Test == ["NONE"] and
      (.Config.Env | all(startswith("GLOBALSTACK_GRADER_") | not)) and
      (.Config.Env | contains(["HOME=/tmp", "ANSIBLE_LOCAL_TEMP=/tmp/ansible-local",
                              "ANSIBLE_REMOTE_TEMP=/tmp/ansible-remote"])) and
      (.HostConfig |
        .LogConfig.Type == "none" and .NetworkMode == $network and .ReadonlyRootfs == true and .CapDrop == ["ALL"] and
        (.CapAdd // []) == [] and .SecurityOpt == ["no-new-privileges"] and
        .Memory == 805306368 and .MemorySwap == .Memory and .NanoCpus == 1000000000 and
        .PidsLimit == 128 and .Privileged == false and
        .Tmpfs == {"/tmp":"rw,nosuid,nodev,size=128m,mode=1777"} and
        (.Binds | sort) == ([$kit + ":/setup:ro", $fixtures + ":/fixtures:ro", $ca + ":/opt/globalstack-ca.crt:ro"] | sort))
    )' >/dev/null || { echo 'isolation: fixed client configuration refused' >&2; return 1; }
}
