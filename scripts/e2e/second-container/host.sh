#!/usr/bin/env bash
set -euo pipefail
fixtures=$(cd "$(dirname "$0")" && pwd)
client=$1
kit=$(realpath "$2")
case "$client" in tofu-host|pulumi-host|ansible-host) ;; *) exit 2 ;; esac

# CI gives the host processes a private network with only loopback. The tools run as the invoking user.
[[ $(id -u) != 0 ]]
if [[ $# = 2 ]]; then
  exec timeout --kill-after=15s 900 sudo unshare --net --pid --fork --kill-child --mount-proc bash -ec '
    ip link set lo up
    exec setpriv --reuid "$1" --regid "$2" --clear-groups --no-new-privs \
      env -i PATH="$5/bin:/usr/sbin:/usr/bin:/bin" bash "$3" "$4" "$5" "$6"
  ' bash "$(id -u)" "$(id -g)" "$fixtures/host.sh" "$client" "$kit" "$(readlink /proc/self/ns/net)"
fi
[[ $# = 3 && $(readlink /proc/self/ns/net) != "$3" ]]
[[ $(ip -o link show | cut -d: -f2 | tr -d ' ') = lo ]]
[[ -z $(ip -4 route show default) && -z $(ip -6 route show default) ]]

work=$(mktemp -d)
cleanup() {
  if [[ -n ${emulator:-} ]]; then kill "$emulator" 2>/dev/null || true; wait "$emulator" || true; fi
  rm -rf "$work"
}
trap cleanup EXIT
umask 077
export HOME="$work/home" TMPDIR="$work" GLOBALSTACK_TLS_DIR="$work/tls"
export GLOBALSTACK_AZURE_PROXY=strict GLOBALSTACK_OUTBOUND=deny
mkdir "$HOME"
globalstack() { node "$kit/emulator/bin/globalstack.mjs" "$@"; }
node "$kit/emulator/bin/globalstack.mjs" start --host 127.0.0.1 --tls >"$work/emulator.log" 2>&1 &
emulator=$!
origin=http://127.0.0.1:4770
for ((i=0; i<60; i++)); do
  kill -0 "$emulator" || { cat "$work/emulator.log" >&2; exit 1; }
  curl -fsS --max-time 1 "$origin/_globalstack/tls/certificate" -o "$work/ca.crt" 2>/dev/null && break
  sleep 1
done
test -s "$work/ca.crt"
settings=$(globalstack env --endpoint "$origin" --for-container 127.0.0.1 --ca-file "$work/ca.crt")
eval "$settings"
test "$HTTPS_PROXY" = "$origin"
node "$fixtures/probe.mjs" direct proxy https
if curl -fsS --noproxy '*' --max-time 5 https://management.azure.com/subscriptions >/dev/null 2>&1; then
  echo 'Direct access to Azure succeeded.' >&2
  exit 1
fi

echo 'rehearsal: started'
case "$client" in
  tofu-host)
    export TF_IN_AUTOMATION=1 CHECKPOINT_DISABLE=1 TF_CLI_CONFIG_FILE="$work/tofu.rc"
    mirror=$(jq -Rn --arg path "$kit/providers" '$path')
    printf 'provider_installation {\n  filesystem_mirror {\n    path = %s\n  }\n}\n' "$mirror" > "$TF_CLI_CONFIG_FILE"
    bash "$fixtures/azapi/check.sh" tofu "$fixtures" host ;;
  pulumi-host|ansible-host)
    bash "$fixtures/project-lifecycle.sh" "$client" "$kit" ;;
esac
