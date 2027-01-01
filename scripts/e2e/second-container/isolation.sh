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
