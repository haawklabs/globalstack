# Sourced by a client's negative checks, after isolation.sh. Needs $here, $run and GSC_EMULATOR_IMAGE,
# and internet access for the open network.

# refused <what> <expected text> <command...>
refused() {
  local what=$1 expected=$2 output; shift 2
  if output=$("$@" 2>&1); then
    printf '%s\n' "$output" | tail -40
    echo "NOT REFUSED: $what" >&2; exit 1
  fi
  if ! grep -qF -- "$expected" <<<"$output"; then
    printf '%s\n' "$output" | tail -40
    echo "REFUSED FOR ANOTHER REASON: $what" >&2; exit 1
  fi
  local line
  line=$(grep -F -m1 -- "$expected" <<<"$output")
  # A long line is cut to start at the expected text, so the log always shows it.
  [[ ${line:0:300} == *"$expected"* ]] || line="...$expected${line#*"$expected"}"
  echo "refused as expected: $what: ${line:0:300}"
}

# Breaks the isolation one setting at a time. The containers and networks start with $run, for the caller to remove.
refuse_broken_isolation() {
  local mode emulator=$run-strict
  docker network create "$run-open" >/dev/null
  docker network create --internal "$run-second" >/dev/null
  # start <name> <proxy mode> <docker run arguments...>
  start() {
    docker run --detach --pull never --name "$run-$1" --network "$run-open" \
      -e GLOBALSTACK_ALLOWED_HOSTS=globalstack -e GLOBALSTACK_TLS_PORT=4771 -e GLOBALSTACK_TLS_DIR=/tmp/tls \
      -e GLOBALSTACK_AZURE_PROXY="$2" "${@:3}" "$GSC_EMULATOR_IMAGE" >/dev/null
    for _ in $(seq 60); do
      docker exec "$run-$1" node -e "fetch('http://127.0.0.1:4770/_globalstack/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null && return
      sleep 1
    done
    echo "Emulator $1 unavailable" >&2; exit 1
  }
  start strict strict --network-alias globalstack
  start pass on
  start denied on -e GLOBALSTACK_OUTBOUND=deny
  probe() {
    docker run --rm --pull never --name "$run-probe" -v "$here/probe.mjs:/probe.mjs:ro" "${@:2}" "$GSC_EMULATOR_IMAGE" node /probe.mjs "$1"
  }
  loopback() { probe proxy --network "container:$run-$1" -e HTTPS_PROXY=http://127.0.0.1:4770; }
  # The two proxy refusals below differ from this passing probe only in the proxy mode, and then the outbound policy.
  loopback strict
  refused "a network with egress" "Network $run-open is not internal with an isolated gateway." require_isolated_network "$run-open"
  refused "a client with the wrong environment" "probe environment: FAILED: HTTPS_PROXY is not the emulator proxy" \
    probe environment --network "$run-open"
  refused "a direct connection out" "probe direct: FAILED: A direct connection to 1.1.1.1:443 succeeded" probe direct --network "$run-open"
  refused "a proxy that passes outside hosts through" "probe proxy: FAILED: CONNECT to an outside host answered 200, not 403" loopback pass
  refused "pass-through hidden by the outbound policy" "probe proxy: FAILED: The proxy is in pass-through mode" loopback denied
  refused "a management request without the certificate" "probe https: FAILED: unable to verify the first certificate" \
    probe https --network "$run-open" -e HTTPS_PROXY=http://globalstack:4770 -e SSL_CERT_FILE=/dev/null
  refused "a third container on the network" "Network $run-open must hold exactly $emulator $run-denied, found:" \
    require_members "$run-open" "$emulator" "$run-denied"
  docker network connect "$run-second" "$emulator"
  refused "a second network attachment" "Container $emulator must be attached to $run-open only, found:" \
    require_only_network "$emulator" "$run-open"
}
