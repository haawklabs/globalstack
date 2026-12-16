# Inspect

[Inspect](https://inspect.aisi.org.uk/) is the evaluation framework of the UK AI Security Institute. `integrations/inspect/` holds what an Inspect task needs to use GlobalStack as the cloud an agent works in: a Compose file for the Docker sandbox, values for the Kubernetes sandbox, a Python package that reads the [grader interface](grader-interface.md), and three example tasks with reference solutions.

The agent works against the Azure surface from its own container. The scorer reads the emulator's stored resources and its hash-chained activity log, which the agent cannot reach. Nothing the agent wrote or said is used for the score.

| Path | What it is |
|---|---|
| `integrations/inspect/compose.yaml` | Docker sandbox: service `default` (the agent) and service `globalstack` (the emulator) on an internal network |
| `integrations/inspect/agent/Dockerfile` | The agent's image: a Python base image with a non-root user. Replace it with your own tools image. |
| `integrations/inspect/k8s/values.yaml` | Values for the `agent-env` chart of the Inspect Kubernetes sandbox. **Not run on a cluster.** |
| `integrations/inspect/globalstack_inspect/` | Grader client, setup solver and scorer |
| `integrations/inspect/storage_container.py`, `fix_template.py`, `transient_faults.py` | Example tasks |
| `integrations/inspect/isolation.py` | A task that checks the sandbox itself |

## Run the examples

Build the emulator image first: the Compose file marks it as local, so Inspect does not pull it. Install `inspect-ai` in a Python environment outside the repository.

```bash
docker build -t globalstack:local -f templates/emulator/Dockerfile .
pip install inspect-ai
cd integrations/inspect
inspect eval storage_container.py --solver reference --model mockllm/model
inspect eval storage_container.py --solver noop --model mockllm/model
```

`--solver reference` runs the scripted reference solution in the agent's container and scores `C`. `--solver noop` does nothing and scores `I`. Neither calls a model; `mockllm/model` is Inspect's built-in stand-in and needs no key. Without `--solver`, the task uses Inspect's `react` agent with a `bash` tool and the model you name.

`GLOBALSTACK_IMAGE` names another emulator image, for example a release image that has the grader interface (0.1.5 or later), pulled beforehand. `GLOBALSTACK_INSPECT_AGENT_IMAGE` names the tag the agent image is built under.

| Task | The agent must | Solvers | What makes it fail |
|---|---|---|---|
| `storage_container.py` | create a resource group, a storage account with given settings and a blob container through the management API | `reference`, `noop` | a missing resource or a wrong property |
| `fix_template.py` | repair an ARM template with two defects (a misspelled SKU and a child name without its `default` segment) and deploy it under a given name | `reference`, `noop` | no deployment of that name in state `Succeeded`, or resources that differ from what the template describes |
| `transient_faults.py` | create a storage account and a container while a [fault plan](fault-injection.md) throttles the first write and holds the account in `Creating` for three seconds | `reference`, `naive`, `noop` | not retrying after `429`, or writing the container before the account is provisioned (`409`) |

The fault plan is in the sample metadata, which Inspect does not show to the model. `naive` sends each write once and never waits; it shows that the faults decide the outcome.

## How the grader stays out of reach

The Compose file follows the [sandbox profile](sandbox-profile.md): one network with `internal: true`, no published port, both containers non-root with a read-only root file system, no capabilities, `no-new-privileges`, and memory, CPU and process limits. The emulator runs with `GLOBALSTACK_AZURE_PROXY=strict` and `GLOBALSTACK_OUTBOUND=deny`.

- **The listener.** `GLOBALSTACK_GRADER_HOST` is not set, so the grader listener binds `127.0.0.1` inside the emulator container. No other container can connect to it. This is the segmentation the sandbox profile documents and checks.
- **The scorer's path.** Inspect runs solvers and scorers in its own process on the host. The scorer calls `sandbox("globalstack").exec(...)`, which runs a short Node.js script inside the emulator container, and that script calls the grader on loopback. The agent's tools use `sandbox()`, which is the `default` service. Nothing in the agent's container can exec into another container: it has no Docker socket.
- **The token.** It comes from the environment of the Inspect process: Compose reads `GLOBALSTACK_GRADER_TOKEN` there and passes it to the emulator only. The tasks call `ensure_grader_token()`, which creates a random token for the run when the variable is not set, or reads the file named by `GLOBALSTACK_GRADER_TOKEN_FILE`. The script in the emulator container reads the token from that container's environment, so the token is in no command line and in no Inspect log. The agent's service has no such variable.

`inspect eval isolation.py --model mockllm/model` checks this from inside the agent's container and scores `C` only when all of it holds:

- a connection to the grader port on the emulator's name and on each of its addresses is refused,
- `/grader/v1/summary` answers `404` on the management, Blob and Key Vault listeners,
- the proxy answers `403` to a tunnel to `127.0.0.1:10020`, `localhost:10020`, `globalstack:10020` and to an outside name and address,
- an outside address cannot be connected to and an outside name does not resolve,
- neither the token value nor the name of its variable is in the agent's environment, in the environment of any process it can read, or in a file under `/tmp`, `/workspace` or `/run/secrets`,
- both containers run as a non-root user without capabilities, with a read-only root file system and without the Docker socket,
- the emulator reports outbound mode `deny` and closed admin routes.

`-T compose=<path>` runs the same check against another Compose file. With `GLOBALSTACK_GRADER_HOST: 0.0.0.0` added to the emulator, the check scores `I` with `the agent can connect to the grader port`.

To call the grader over HTTP instead, for a scorer that runs in a container on a second network as the [deployment advice](grader-interface.md#deployment-advice) describes, set `GLOBALSTACK_GRADER_URL` and `GLOBALSTACK_GRADER_TOKEN` (or `GLOBALSTACK_GRADER_TOKEN_FILE`) in the environment of the Inspect process. The package then uses `urllib` and does not exec into the emulator. No Compose file for that layout is shipped.

## The package

`globalstack_inspect.grader` uses the Python standard library only and works without Inspect.

| Name | Use |
|---|---|
| `GraderClient(transport)` | `summary()`, `resources(type=..., resourceGroup=..., subscription=...)`, `activity()`, `reset()`, `save_snapshot(name)`, `restore_snapshot(name)`, `snapshots()`, `delete_snapshot(name)`, `set_faults(plan)`, `faults()`, `clear_faults()`. All are coroutines. An answer other than `200` or `201` raises `GraderError`. |
| `activity()` | Reads the whole log in pages and returns the pages, the entries and a `ChainCheck`. |
| `verify_chain(pages)` | Checks the genesis, every hash, the sequence numbers, the link between pages and the head, as [Verify the chain](grader-interface.md#verify-the-chain) describes. |
| `http_transport(url, token)` | Direct HTTP with `urllib`, without proxy variables. |
| `sandbox_transport(service)` | Through `sandbox(service).exec`, for the Compose file above. |
| `grader()` | A client with the HTTP transport when `GLOBALSTACK_GRADER_URL` is set, otherwise the sandbox transport. |
| `globalstack_setup()` | Solver for `Task(setup=...)`. Reads optional sample metadata: `seed` (management requests sent from inside the emulator container), `snapshot` (a name: the seeded state is saved and restored), `faults` (a fault plan). Without `seed` it sends a reset. It stores `startedAt` and the chain ID for the scorer. |
| `globalstack_state()` | Scorer. See below. |
| `do_nothing()` | Solver that takes no action, as a negative control. |

Put `integrations/inspect` on `PYTHONPATH`, or keep task files next to the package as the examples do.

### What the scorer checks

`globalstack_state()` reads the sample metadata key `expect`:

```python
Sample(
    input="...",
    metadata={
        "expect": {
            "resources": [
                {
                    "type": "Microsoft.Storage/storageAccounts",
                    "name": "gsireports01",
                    "resourceGroup": "rg-reports",
                    "properties": {"sku.name": "Standard_LRS", "properties.minimumTlsVersion": "TLS1_2"},
                },
                {"type": "Microsoft.Storage/storageAccounts", "name": "leftover01", "absent": True},
            ],
            "activity": [{"listener": "arm", "method": "PUT", "status": 429, "faultRule": "throttle-first-write", "min": 1}],
        }
    },
)
```

- **Resources.** Each entry must be in `/grader/v1/resources` by type and name (not case-sensitive), in the resource group when one is given. A child resource has its full name, such as `account/default/container`. Each key under `properties` is a dotted path into the resource as the grader returns it and must equal the value. `absent` turns the entry into a resource that must not exist.
- **Activity.** Each entry counts log entries that match `listener`, `method`, `status`, `operation`, `pathContains` and `faultRule`, and compares the count with `min` (default 1) and `max`.
- **Chain.** The whole activity log must verify, and no entry may have been dropped.
- **Restart.** `startedAt` and the chain ID must be the ones `globalstack_setup()` stored. A restart of the emulator or a reset during the sample scores `I`.

The score is `C` or `I`. Its explanation lists every failed check, and its metadata holds the resource counts, the number of verified entries, the chain ID and head, and the fault counters.

### Between samples

Inspect starts a new Compose project for every sample, so each sample gets an emulator that has just started. `reset()` and `restore_snapshot()` are for a setup solver that prepares a starting state, and for runs that keep one emulator across samples. `fix_template.py` seeds a resource group, saves the snapshot `task-start` and restores it before the agent starts.

## Kubernetes

`integrations/inspect/k8s/values.yaml` describes the same two services for the built-in `agent-env` chart of the [Inspect Kubernetes sandbox](https://k8s-sandbox.aisi.org.uk/). **It has not been run on a cluster.** It was written from the chart's documentation and from the Docker result.

- Each service is a pod, so the emulator's loopback, and with it the grader listener, is not shared with the agent's pod. The scorer reaches the grader through `sandbox("globalstack").exec`, as on Docker.
- The chart denies egress unless a domain, address range or entity is allowed. The file allows none.
- The token comes from a Secret named `globalstack-grader` that you create in the namespace before the run. Only the emulator's pod reads it. `ensure_grader_token()` has no effect here, and `isolation.py` compares against the variable of the Inspect process, so export the same value there before running that check.
- Open points: whether the chart passes `securityContext`, `workingDir`, `valueFrom` in `env` and the `httpHeaders` of the readiness probe through as written; whether the emulator and the agent image run under gVisor, the chart's default runtime; and whether both images are available to the cluster's nodes. A task selects the file with `sandbox=("k8s", "k8s/values.yaml")`.

## Verified

Run on 2026-12-16 on a Linux x64 virtual machine with Docker Engine 29, Compose 5.6, Python 3.12 and inspect-ai 0.3.297, with the emulator image built from the repository:

| Task | Solver | Score |
|---|---|---|
| `storage_container` | `reference` | `C` |
| `storage_container` | `noop` | `I` |
| `fix_template` | `reference` | `C` |
| `fix_template` | `noop` | `I` |
| `transient_faults` | `reference` | `C` |
| `transient_faults` | `naive` | `I` |
| `transient_faults` | `noop` | `I` |
| `isolation` | its own probe | `C` |
| `isolation`, grader bound to `0.0.0.0` | its own probe | `I` |

In every run the activity chain verified. The reference solutions use Python's `urllib` with the variables of [Clients in another container](container-networking.md) only: requests go to `https://management.azure.com` through the proxy with the certificate verified.

`docker compose up --wait` on the Compose file took 2.7 seconds in three runs, from the command to both containers up and the emulator healthy, and `docker compose down` took 0.5 seconds. One `inspect eval` of one sample took 7 to 12 seconds in total, of which the sample itself took 2 to 6 seconds.

`scripts/repository/inspect-integration.test.mjs` runs with `npm run test:repository`, without Docker and without Inspect. It checks the Compose file and the Kubernetes values against the profile, parses the Python sources, and runs the standard-library client against an emulator process: resources, paged activity, chain verification including an edited, a truncated and a reordered log, reset, snapshot, restore, faults and a wrong token. The Python tests are skipped where `python3` is not installed.

## Not verified

- **A run with a model.** No model was called. The `react` agent that the tasks use by default was not run, so the prompts and the tool setup are untested with a model, and no task has a measured solve rate.
- **Kubernetes.** See above.
- **The direct HTTP layout** with a scorer on a second network. The HTTP transport itself is covered by the repository test on loopback.
- **Other tools in the agent's container.** The agent image has Python and curl. The Azure CLI, Bicep, Terraform and the Azure SDKs were not run in it; [Clients in another container](container-networking.md#what-was-verified) lists what was verified through the proxy.
- **Attacks on the emulator.** `isolation.py` probes the paths listed above. It does not try to break the emulator process. [What the grader interface does not protect against](grader-interface.md#what-it-does-not-protect-against) applies.
- **Other container runtimes and hosts.** Docker Desktop, rootless Docker, Podman and gVisor were not run.
- **Parallel samples.** Every run had one sample.

Limits to know:

- The Inspect log holds what the scorer read from the grader, including resource properties, which can contain secrets a task deployed. The log is on the scorer's side.
- The health check of the emulator container calls the management API every 10 seconds, and each call is an entry in the activity log.
- `fix_template.py` uses two defects that the emulator rejects as Azure does. The emulator does not reject every template Azure rejects, so check a new defect against the emulator before building a task on it.
- Data-plane contents such as blobs and secrets are not in the grader's resource list. A scorer that needs them has to read the data plane itself.
