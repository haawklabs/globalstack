# Sourced by a client's negative checks, after isolation.sh. Needs $here, $run, $work and GSC_EMULATOR_IMAGE.

# Most failures are a single sanitized line. Pip checks can name an anchored terminal line or block.
verdict() {
  awk '/^[[:space:]]*$|^\[notice\] / { next }
       /^[^[:space:]]/ { for (i in lines) delete lines[i]; n = 0 }
       { lines[++n] = $0 }
       END { for (i = 1; i <= n; i++) print lines[i] }'
}

refused() {
  local what=$1 expected=$2 output ended status=0 allowed=1 LC_ALL=C
  shift 2
  if [[ ${1:-} == status=* ]]; then
    allowed=${1#status=}
    shift
  fi
  [[ $allowed == 1 || $allowed == 2 ]] || return 1
  output=$(
    "$@" 2>&1 | tr '\000' '?' | head -c 262145
    statuses=("${PIPESTATUS[@]}")
    printf .
    exit "${statuses[0]}"
  ) || status=$?
  output=${output%.}
  if [ "$status" -ne "$allowed" ] || [ "${#output}" -gt 262144 ]; then
    echo "Unexpected exit status or output limit in $what" >&2
    return 1
  fi
  ended=$(verdict <<<"$output")
  if [[ $expected == regex:* ]]; then
    [[ $ended =~ ^${expected#regex:}$ ]] || ended=
  elif [[ $ended != "$expected" ]]; then
    ended=
  fi
  if [ -z "$ended" ]; then
    echo "Unexpected diagnostic in $what" >&2
    return 1
  fi
  echo "Refused as expected for $what"
  if [ -n "${case_result:-}" ]; then
    printf '%s\t%s\n' "$allowed" "$what" >>"$case_result"
  fi
}

# together <command> <name> <argument...>: runs the command with the name and arguments beside the others, four at a time.
# The command makes its own folder, containers and networks.
# settle waits for all of them and fails unless every one passed. GSC_SHARD=<k>/<n> runs only every nth check, starting
# with the kth, so that n jobs can split them. Without it every check runs.
checks=() workers=() listed=0
together() {
  local n=${#checks[@]} shard=${GSC_SHARD:-1/1}
  if [[ ! $shard =~ ^([1-9])/([1-9])$ ]] || [ "${BASH_REMATCH[1]}" -gt "${BASH_REMATCH[2]}" ]; then
    echo "GSC_SHARD must be <k>/<n>, not $shard" >&2
    exit 1
  fi
  if declare -p required_cases >/dev/null 2>&1 && [[ ${required_cases[listed]:-} != "$2" ]]; then
    echo 'rehearsal: check registration disagrees with the required cases' >&2
    return 70
  fi
  listed=$((listed + 1))
  [ $(((listed - 1) % BASH_REMATCH[2] + 1)) -eq "${BASH_REMATCH[1]}" ] || return 0
  checks+=("$2")
  mkdir -p "$work/results" || return 70
  while [ "$(jobs -rp | wc -l)" -ge 4 ]; do wait -n || true; done
  {
    trap - EXIT
    trap ':' TERM
    set +em
    (set -e; case_result="$work/results/$n.refusals"; "$@") 2>&1 | head -c 262145 >"$work/results/$n.log"
    statuses=("${PIPESTATUS[@]}")
    status=${statuses[0]}
    if [ "${statuses[1]}" -ne 0 ] || [ "$(wc -c <"$work/results/$n.log")" -gt 262144 ]; then status=70; fi
    printf "%s\n" "$status" >"$work/results/$n.status"
    [ "$status" -ne 0 ] || printf '%s\n' "${checks[n]}" >"$work/results/$n.passed"
  } &
  workers+=("$!")
}

settle() {
  local n failed=0
  wait
  for n in "${!checks[@]}"; do
    if [ -e "$work/results/$n.passed" ]; then
      printf 'Passed %s\n' "${checks[n]}"
      continue
    fi
    printf 'FAILED: %s (exit %s)\n' "${checks[n]}" "$(cat "$work/results/$n.status" 2>/dev/null || echo unknown)"
    failed=1
  done
  echo "${#checks[@]} of $listed checks ran side by side, shard ${GSC_SHARD:-1/1}."
  [ "${#checks[@]}" -gt 0 ] || failed=1
  return "$failed"
}

# failed_provisioning <image with Python>: the emulator accepts a write and then fails it. arm.py has to refuse the result.
failed_provisioning() {
  local emulator=$run-faults ready=
  # By name, so that the token is in no argument list.
  GLOBALSTACK_GRADER_TOKEN=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n') docker run "${labels[@]}" "${service_limits[@]}" --detach --pull never --name "$emulator" \
    --network none -e GLOBALSTACK_GRADER_PORT=10020 -e GLOBALSTACK_GRADER_HOST=127.0.0.1 -e GLOBALSTACK_GRADER_TOKEN "$GSC_EMULATOR_IMAGE" >/dev/null || return 70
  for _ in $(seq 60); do
    docker_seconds=3 docker exec "$emulator" node -e "fetch('http://127.0.0.1:4770/_globalstack/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null && { ready=1; break; }
    sleep 1
  done
  [ "$ready" = 1 ] || return 70
  same_image "$emulator" "$GSC_EMULATOR_IMAGE" || return 70
  docker exec "$emulator" node -e "fetch('http://127.0.0.1:10020/grader/v1/faults', { method: 'PUT',
    headers: { authorization: 'Bearer ' + process.env.GLOBALSTACK_GRADER_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ rules: [{ match: { resourceType: 'Microsoft.Storage/storageAccounts' },
      effect: { type: 'failProvisioning', code: 'Refused', message: 'refused' } }] }) }).then(async r => process.exit(r.ok && (await r.json()).rules?.length === 1 ? 0 : 1)).catch(() => process.exit(1))" || return 70
  docker run "${labels[@]}" "${client_limits[@]}" --rm -i --pull never --name "$run-faulty" --network "container:$emulator" -v "$here/arm.py:/lib/arm/arm.py:ro" \
    -e HOME=/tmp -e PYTHONDONTWRITEBYTECODE=1 -e PYTHONPATH=/lib/arm -e GLOBALSTACK_ENDPOINT=http://127.0.0.1:4770 "$1" python - <<'PYTHON'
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
  local emulator=$run-strict ready=
  docker network create "${labels[@]}" "$run-open" >/dev/null || return 70
  docker network create "${labels[@]}" --internal "$run-second" >/dev/null || return 70
  # Stands for an outside host: our own listener on a test network of its own, so no check depends on the internet.
  docker network create "${labels[@]}" --internal "$run-outside" >/dev/null || return 70
  docker run "${labels[@]}" "${service_limits[@]}" --detach --pull never --name "$run-listener" --network "$run-outside" --network-alias outside.test "$GSC_EMULATOR_IMAGE" \
    node -e "require('node:net').createServer(socket => socket.on('error', () => {})).listen(443)" >/dev/null || return 70
  for _ in $(seq 30); do
    docker exec "$run-listener" node -e "require('node:net').connect(443,'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))" 2>/dev/null && { ready=1; break; }
    sleep 1
  done
  [ "$ready" = 1 ] || return 70
  # start <name> <proxy mode> <docker run arguments...>
  start() {
    docker run "${labels[@]}" "${service_limits[@]}" --detach --pull never --name "$run-$1" --network "$run-open" \
      -e GLOBALSTACK_ALLOWED_HOSTS=globalstack -e GLOBALSTACK_TLS_PORT=4771 -e GLOBALSTACK_TLS_DIR=/tmp/tls \
      -e GLOBALSTACK_AZURE_PROXY="$2" "${@:3}" "$GSC_EMULATOR_IMAGE" >/dev/null || return 70
    same_image "$run-$1" "$GSC_EMULATOR_IMAGE" || return 70
    for _ in $(seq 60); do
      docker exec "$run-$1" node -e "fetch('http://127.0.0.1:4770/_globalstack/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null && return
      sleep 1
    done
    echo "Emulator $1 unavailable" >&2; return 70
  }
  start strict strict --network-alias globalstack || return 70
  start pass on || return 70
  docker network connect "$run-outside" "$run-pass" || return 70
  start denied on -e GLOBALSTACK_OUTBOUND=deny || return 70
  probe() {
    docker run "${labels[@]}" "${client_limits[@]}" --rm --pull never --name "$run-probe" -v "$here/probe.mjs:/probe.mjs:ro" "${@:2}" "$GSC_EMULATOR_IMAGE" node /probe.mjs "$1"
  }
  loopback() { probe proxy=outside.test --network "container:$run-$1" -e HTTPS_PROXY=http://127.0.0.1:4770; }
  # The two proxy refusals below differ from this passing probe only in the proxy mode, and then the outbound policy.
  loopback strict || return 70
  refused egress "Network $run-open is not internal with an isolated gateway." require_isolated_network "$run-open" || return 70
  refused proxy-environment "probe environment: FAILED: HTTPS_PROXY is not the emulator proxy" \
    probe environment --network "$run-open" || return 70
  refused direct-egress "probe direct: FAILED: A direct connection to outside.test:443 succeeded" \
    probe direct=outside.test --network "$run-outside" || return 70
  refused proxy-pass "probe proxy: FAILED: CONNECT to an outside host answered 200, not 403" loopback pass || return 70
  refused proxy-deny "probe proxy: FAILED: The proxy is in pass-through mode" loopback denied || return 70
  refused untrusted-ca "probe https: FAILED: unable to verify the first certificate" \
    probe https --network "$run-open" -e HTTPS_PROXY=http://globalstack:4770 -e SSL_CERT_FILE=/dev/null || return 70
  # The runner requires the grader's port to be closed to a client. A port that listens stands for it.
  refused accepting-port "probe closed: FAILED: 127.0.0.1:4770 accepts connections" \
    probe closed=127.0.0.1:4770 --network "container:$run-denied" || return 70
  refused network-members "Network $run-open must hold exactly $emulator $run-denied, found: $run-denied $run-pass $emulator" \
    require_members "$run-open" "$emulator" "$run-denied" || return 70
  docker network connect "$run-second" "$emulator" || return 1
  refused network-attachment "Container $emulator must be attached to $run-open only, found: $run-open $run-second " \
    require_only_network "$emulator" "$run-open" || return 70
}
