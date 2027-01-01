# Sourced by a client's negative checks, after isolation.sh. Needs $here, $run, $work and GSC_EMULATOR_IMAGE.

# The failure a command ended on: its last unindented line with the indented lines and closing brackets under it. Blank lines, Ansible's
# recap and pip's notices are left out. Anything printed earlier, an ignored error for one, is not what ended the run.
verdict() {
  grep -Ev '^[[:space:]]*$|^PLAY RECAP |^[^[:space:]]+ +: ok=[0-9]+ |^\[notice\] ' |
    awk '/^[^][:space:]}]/ { block = "" } { block = block $0 "\n" } END { printf "%s", block }'
}

# refused <what> <expected text> <command...>: the command has to fail, and the expected text has to be in its verdict.
refused() {
  local what=$1 expected=$2 output ended; shift 2
  if output=$("$@" 2>&1); then
    printf '%s\n' "$output" | tail -40
    echo "NOT REFUSED: $what" >&2; exit 1
  fi
  ended=$(verdict <<<"$output")
  if ! grep -qF -- "$expected" <<<"$ended"; then
    printf '%s\n' "$output" | tail -40
    echo "REFUSED FOR ANOTHER REASON: $what" >&2; exit 1
  fi
  local line
  line=$(grep -F -m1 -- "$expected" <<<"$ended")
  # A long line is cut to start at the expected text, so the log always shows it.
  [[ ${line:0:300} == *"$expected"* ]] || line="...$expected${line#*"$expected"}"
  echo "refused as expected: $what: ${line:0:300}"
}

# together <command> <name> <argument...>: runs the command with the name and arguments beside the others, four at a time.
# The command makes its own folder, containers and networks. Its output is printed in one piece when it ends.
# settle waits for all of them and fails unless every one passed. GSC_SHARD=<k>/<n> runs only every nth check, starting
# with the kth, so that n jobs can split them. Without it every check runs.
checks=() listed=0
together() {
  local n=${#checks[@]} shard=${GSC_SHARD:-1/1}
  if [[ ! $shard =~ ^([1-9])/([1-9])$ ]] || [ "${BASH_REMATCH[1]}" -gt "${BASH_REMATCH[2]}" ]; then
    echo "GSC_SHARD must be <k>/<n>, not $shard" >&2
    exit 1
  fi
  listed=$((listed + 1))
  [ $(((listed - 1) % BASH_REMATCH[2] + 1)) -eq "${BASH_REMATCH[1]}" ] || return 0
  checks+=("$2")
  mkdir -p "$work/results"
  while [ "$(jobs -rp | wc -l)" -ge 4 ]; do wait -n || true; done
  {
    trap - EXIT
    set +e
    (set -e; "$@") >"$work/results/$n.log" 2>&1
    [ $? -ne 0 ] || touch "$work/results/$n.passed"
    flock "$work/results" cat "$work/results/$n.log"
  } &
}

settle() {
  local n failed=0
  wait
  for n in "${!checks[@]}"; do
    [ -e "$work/results/$n.passed" ] && continue
    printf 'FAILED: %s\n' "${checks[n]}"
    cat "$work/results/$n.log"
    failed=1
  done
  echo "${#checks[@]} of $listed checks ran side by side, shard ${GSC_SHARD:-1/1}."
  [ "${#checks[@]}" -gt 0 ] || failed=1
  return "$failed"
}

# failed_provisioning <image with Python>: the emulator accepts a write and then fails it. arm.py has to refuse the result.
failed_provisioning() {
  local emulator=$run-faults
  # By name, so that the token is in no argument list.
  GLOBALSTACK_GRADER_TOKEN=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n') docker run --detach --pull never --name "$emulator" \
    --network none -e GLOBALSTACK_GRADER_PORT=10020 -e GLOBALSTACK_GRADER_TOKEN "$GSC_EMULATOR_IMAGE" >/dev/null
  for _ in $(seq 60); do
    docker exec "$emulator" node -e "fetch('http://127.0.0.1:4770/_globalstack/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null && break
    sleep 1
  done
  docker exec "$emulator" node -e "fetch('http://127.0.0.1:10020/grader/v1/faults', { method: 'PUT',
    headers: { authorization: 'Bearer ' + process.env.GLOBALSTACK_GRADER_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ rules: [{ match: { resourceType: 'Microsoft.Storage/storageAccounts' },
      effect: { type: 'failProvisioning', code: 'Refused', message: 'refused' } }] }) }).then(r => process.exit(r.ok ? 0 : 1))"
  docker run --rm -i --pull never --name "$run-faulty" --network "container:$emulator" -v "$here/arm.py:/lib/arm/arm.py:ro" \
    -e PYTHONPATH=/lib/arm -e GLOBALSTACK_ENDPOINT=http://127.0.0.1:4770 "$1" python - <<'PYTHON'
import io, sys, arm
group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/gs-faults'
account = group + '/providers/Microsoft.Storage/storageAccounts/gsfaults01'


def step(name, changed):
    sys.stdin = io.StringIO('{"changed": %s}' % changed)
    arm.step(name, account, '2023-05-01', '{}')


arm.call('PUT', group + '?api-version=2022-09-01', (200, 201), {'location': 'eastus'})
step('start', 'false')
arm.call('PUT', account + '?api-version=2023-05-01', (200, 201, 202),
         {'location': 'eastus', 'kind': 'StorageV2', 'sku': {'name': 'Standard_LRS'}, 'tags': {'stage': 'initial'}})
step('create', 'true')
PYTHON
}

# Breaks the isolation one setting at a time. The containers and networks start with $run, for the caller to remove.
refuse_broken_isolation() {
  local mode emulator=$run-strict
  docker network create "$run-open" >/dev/null
  docker network create --internal "$run-second" >/dev/null
  # Stands for an outside host: our own listener on a test network of its own, so no check depends on the internet.
  docker network create --internal "$run-outside" >/dev/null
  docker run --detach --pull never --name "$run-listener" --network "$run-outside" --network-alias outside.test "$GSC_EMULATOR_IMAGE" \
    node -e "require('node:net').createServer(socket => socket.on('error', () => {})).listen(443)" >/dev/null
  for _ in $(seq 30); do
    docker exec "$run-listener" node -e "require('node:net').connect(443,'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))" 2>/dev/null && break
    sleep 1
  done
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
  docker network connect "$run-outside" "$run-pass"
  start denied on -e GLOBALSTACK_OUTBOUND=deny
  probe() {
    docker run --rm --pull never --name "$run-probe" -v "$here/probe.mjs:/probe.mjs:ro" "${@:2}" "$GSC_EMULATOR_IMAGE" node /probe.mjs "$1"
  }
  loopback() { probe proxy=outside.test --network "container:$run-$1" -e HTTPS_PROXY=http://127.0.0.1:4770; }
  # The two proxy refusals below differ from this passing probe only in the proxy mode, and then the outbound policy.
  loopback strict
  refused "a network with egress" "Network $run-open is not internal with an isolated gateway." require_isolated_network "$run-open"
  refused "a client with the wrong environment" "probe environment: FAILED: HTTPS_PROXY is not the emulator proxy" \
    probe environment --network "$run-open"
  refused "a direct connection out" "probe direct: FAILED: A direct connection to outside.test:443 succeeded" \
    probe direct=outside.test --network "$run-outside"
  refused "a proxy that passes outside hosts through" "probe proxy: FAILED: CONNECT to an outside host answered 200, not 403" loopback pass
  refused "pass-through hidden by the outbound policy" "probe proxy: FAILED: The proxy is in pass-through mode" loopback denied
  refused "a management request without the certificate" "probe https: FAILED: unable to verify the first certificate" \
    probe https --network "$run-open" -e HTTPS_PROXY=http://globalstack:4770 -e SSL_CERT_FILE=/dev/null
  # The runner requires the grader's port to be closed to a client. A port that listens stands for it.
  refused "a port that accepts connections" "probe closed: FAILED: 127.0.0.1:4770 accepts connections" \
    probe closed=127.0.0.1:4770 --network "container:$run-denied"
  refused "a third container on the network" "Network $run-open must hold exactly $emulator $run-denied, found: $run-denied $run-pass $emulator" \
    require_members "$run-open" "$emulator" "$run-denied"
  docker network connect "$run-second" "$emulator"
  refused "a second network attachment" "Container $emulator must be attached to $run-open only, found: $run-open $run-second" \
    require_only_network "$emulator" "$run-open"
}
