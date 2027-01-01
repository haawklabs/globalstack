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
