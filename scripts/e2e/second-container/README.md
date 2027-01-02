# Rehearse Azure clients against disposable local state

Run from the repository root on Linux x86-64 with Docker. Stage trusted dependencies
while connected. The rehearsal uses local images only. Each invocation creates a new
emulator and client on an isolated internal bridge or a loopback network. The clients trust the emulator certificate and use synthetic credentials.
Keep the kit outside the checkout. Do not mount cloud profiles or an existing state directory.

Build `globalstack-rehearsal:local` from `templates/emulator/Dockerfile`, then run a client from the repository root. Choose its key from `clients.lock.json`.

```bash
(
  client=ans
  scratch=$(mktemp -d) || exit
  trap 'rm -rf -- "$scratch"' EXIT
  export GSC_CLIENT_KIT="$scratch/kit" GSC_EMULATOR_IMAGE=globalstack-rehearsal:local
  bash scripts/e2e/second-container/prepare.sh "$client" "$GSC_CLIENT_KIT" &&
    bash scripts/e2e/client-rehearsal.sh "$client"
)
```

To change the versions, set the image and the collection version, address and hash (the
Galaxy API lists them) in `clients.lock.json`, and the `ansible-core` line in
`ansible-requirements.txt` if that changes too. Then make the pins again, also for an image
with another Python version. Set `f=$PWD/scripts/e2e/second-container` before running this command.

```bash
(
  kit=$(mktemp -d "$f/.pins.XXXXXXXX") || exit
  trap 'rm -rf -- "$kit"' EXIT
  bash "$f/prepare-ansible.sh" "$kit" --pins >"$kit/pins" &&
    mv -T -- "$kit/pins" "$f/ansible-requirements.txt"
)
```

## Checks shared by the clients

Before an ordinary container client starts, the rehearsal requires an internal network
with an isolated gateway that holds only the emulator and the client, and runs `probe.mjs`:
no direct connection out, a strict proxy that refuses outside hosts, and an HTTPS
management request that succeeds with the emulator certificate.

For `tofu-host`, `pulumi-host` and `ansible-host`, preparation exports the pinned
runtimes and dependencies from their images. The rehearsal uses `sudo unshare`
on Linux to create a network namespace with only loopback. The emulator and
tool run directly as the invoking user. The tool receives its trust settings and
synthetic credentials in the environment. No host trust or name resolution
settings change.

- `arm.py` holds what each lifecycle step must report and leave stored, and checks it with its own read of the
  management API. A client sends `arm.py step <step> <resource ID> <api version> <properties> <refusal text>` its
  report as JSON. With `GSC_PROVE` set to the resource names, the runner then reads the emulator's record of requests
  from outside the client and runs `arm.py proven`, which requires the client's own requests for every step.
  The `ansible-*.yml` files do this for Ansible, with the names under `proven` in `clients.lock.json`.
- `test_arm.py` gives the rules of `arm.py` and of `refused` wrong inputs, without containers.
- `negatives.sh` has `refused`, which requires a command to end on a given message, and
  the broken isolation cases and failed provisioning. `together` and `settle` run checks side by side. Their outside host is a listener on a test network of its own. `ansible-negative.sh` adds the ones for the pins and the lifecycle.

What each claim rests on. The record is the activity log of the [grader interface](../../../docs/evaluation/grader-interface.md),
which listens only inside the emulator's container. `arm.py` marks in it where its own requests begin and end. The runner
seals the run before it reads the log. `arm.py` rejects a log that does not match the seal receipt. It also rejects
recorder refusals, handler failures, unanswered or unfinished requests, cut entries and writes that belong to no
request. A completed HTTP error can be followed by a retry. Each step still needs qualifying activity.
The marks must pair. The grader rejects writes and removals attributed to client requests made after the last step. Late writes count against the request that caused them, even when recorded after the final mark.

| Claim | From the server | From the client only |
|---|---|---|
| The client did the step | One request of its own: a direct read (a list step may use the unfiltered collection), an accepted write, a refused delete, or a delete that removed the resource | The marks that separate the steps |
| Nothing was written by an unchanged step | No change recorded for the client's requests, late writes included, no write sent, and the resource read back is the same | |
| The resource is stored as documented, or gone | `arm.py`'s own read after the step | |
| The lock refused the delete | The delete answered 409, and `ScopeLocked` in the activity log | That the module's whole error is that refusal |
| `changed`, failed and skipped | | The module's report |
| What the info modules show | | The module's report, compared in the playbook |
| Client and collection versions | | The files in the client container |

The [Client checks](../../../.github/workflows/client-checks.yml) workflow requires a result for each client in the lock and splits the Ansible rehearsal and negative checks between two jobs. It runs weekly, before releases,
on pull requests that change the rehearsal files, and by hand with `gh workflow run client-checks.yml`.
