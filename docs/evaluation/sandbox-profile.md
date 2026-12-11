# Sandbox profile

Evaluation frameworks run the services of a task inside hardened sandboxes: no outbound network, a non-root user, a read-only root file system, no added capabilities, no Docker socket, declared CPU and memory limits, and ports above 1024. This page gives the flags under which the GlobalStack container image runs that way, the startup time and memory measured under them, and what the check behind the numbers proves.

`scripts/evaluation/sandbox-profile.mjs` runs the check. The `Sandbox profile` workflow builds the image and runs it on every pull request and on every push to `main`, and attaches the report.

## The profile

```bash
docker network create --internal eval-net
export GLOBALSTACK_GRADER_TOKEN="$(openssl rand -hex 32)"
docker run --detach --name globalstack --network eval-net \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,nodev,size=16m \
  --cap-drop ALL --security-opt no-new-privileges \
  --memory 512m --memory-swap 512m --cpus 1 --pids-limit 256 \
  --no-healthcheck \
  --env GLOBALSTACK_ALLOWED_HOSTS=globalstack \
  --env GLOBALSTACK_GRADER_PORT=10020 \
  --env GLOBALSTACK_GRADER_TOKEN \
  "$IMAGE"
```

`IMAGE` is the emulator image, for example one built with `docker build -t globalstack:local -f templates/emulator/Dockerfile .`. The [grader interface](grader-interface.md) is not part of release 0.1.4 or earlier.

| Flag | Why |
|---|---|
| `--network eval-net`, created with `--internal` | The network has no route out. Other containers on it reach the emulator by name. No port is published; `docker run --network none` would leave no way to reach the emulator at all. |
| `--read-only` | The image needs no writable root file system. State is in memory. |
| `--tmpfs /tmp:...` | The only path the emulator writes: the IoT Hub MQTT listener stores its generated TLS certificate and key in a new directory under `/tmp` at start. Without the mount the emulator still starts, logs `IoT Hub MQTT endpoint not started` and runs without that one listener. `GLOBALSTACK_IOTHUB_MQTT_PORT=off` removes the need for the mount. |
| `--cap-drop ALL`, `--security-opt no-new-privileges` | The process needs no capability. Every port is above 1024. |
| no `--user` | The image already runs as `node`, uid 1000. Pass `--user <uid>:<gid>` for another non-root user; nothing in the image has to be owned by it. |
| `--memory`, `--memory-swap`, `--cpus`, `--pids-limit` | Declared limits. The measurements below were taken under them. |
| `--no-healthcheck` | The image's health check connects to the management API on loopback every 10 seconds. With it off, the connection counters of the container show only what the emulator itself did. Leave it on if your framework waits for the health status. |
| `GLOBALSTACK_ALLOWED_HOSTS=globalstack` | Lets clients call the management API as `http://globalstack:4770`. Without it a request under a container name gets `403 HostNotAllowed`; see [which hostnames are accepted](../endpoints.md#which-hostnames-are-accepted). |
| `GLOBALSTACK_GRADER_PORT`, `GLOBALSTACK_GRADER_TOKEN` | Turn the grader interface on. The token is passed by name, so it does not appear in the command line. |

Nothing else is needed: no volume, no Docker socket, no published port, no added capability.

### Reaching it from another container

- **Management API**: `http://globalstack:4770` with `Authorization: Bearer globalstack-local-token`. The image binds every listener to `0.0.0.0`, so all ports answer on the internal network. `/_globalstack/health` is the readiness route.
- **Data planes**: connect to the same container name on the service's port and send the Azure hostname of the resource in the `Host` header, for example `Host: mystore.blob.core.windows.net` on port 10000 or `Host: myvault.vault.azure.net` on port 10003. See [how `Host` header routing works](../endpoints.md#how-host-header-routing-works). Azure hostnames are always accepted, so `GLOBALSTACK_ALLOWED_HOSTS` does not have to list them.
- **Grader**: the grader listener stays on `127.0.0.1` inside the container, so no other container reaches it. The check reads it with `docker exec`. For a grader in a container of its own, attach the emulator to a second internal network that the agent is not on and set `GLOBALSTACK_GRADER_HOST` to the emulator's address on that network, as the [deployment advice](grader-interface.md#deployment-advice) says.

A gap to know about: an unmodified Azure SDK client in another container builds its URL from the resource's Azure hostname and usually insists on HTTPS. The image has no built-in DNS answer or TLS endpoint for those names on a container network. Clients that set the `Host` header themselves work, as the check's workload does; for SDK clients see [SDK clients](../endpoints.md#sdk-clients).

## Measured

Measured on 2026-12-11 on a 4 vCPU, 31 GiB Linux x64 virtual machine with Docker Engine 29 and the default `runc` runtime, with the flags above, over eight runs. The image held the sources of the commit that added this page.

| Measurement | Value | Default threshold |
|---|---|---|
| Startup: `docker run` called to first `200` from `/_globalstack/health` | 1.2 to 1.7 s | 4000 ms (`--max-startup-ms`) |
| Memory, idle, 2 s after the first healthy answer | 52 to 54 MiB | 128 MiB (`--max-memory-mib`) |
| Memory after the workload | 56 to 58 MiB | 128 MiB |
| Memory, cgroup peak including page cache | 60 to 63 MiB | not checked |
| Image size, uncompressed | about 290 MiB (image built by the CI job) | not checked |

The startup time includes the time Docker takes to create and start the container. Memory is what `docker stats` reports, which leaves out inactive page cache. The numbers describe that machine and that workload; the report of each CI run holds the numbers for its runner. The CI job raises the startup threshold to 8000 ms because shared runners start containers more slowly.

## What the check does

```bash
docker build -t gs-sandbox-profile:local -f templates/emulator/Dockerfile .
node scripts/evaluation/sandbox-profile.mjs gs-sandbox-profile:local
```

The script needs Docker and Node.js and has no dependencies. It never pulls an image. It:

1. creates an internal network and starts the emulator on it with the flags above and a random grader token,
2. polls `/_globalstack/health` from the host at the container's address and records the time to the first healthy answer,
3. samples memory with `docker stats`, idle and again during and after the workload,
4. starts a second container from the same image on the same network, with the same restrictions, and pipes it a Node.js script that uses only built-ins. That client creates a resource group, a storage account, a Key Vault, a managed identity, a virtual network, an App Configuration store and a Log Analytics workspace through the management API, uploads and reads a blob with a Shared Key signature, and sets and reads a Key Vault secret,
5. has the client try to connect to an outside address, resolve an outside name and connect to the grader port, all of which must fail,
6. reads `/proc/1/status` and `/proc/net/snmp` in the emulator container: the process must be non-root with no effective capability, and the network namespace must count zero outgoing TCP connection attempts and zero sent UDP datagrams,
7. reads the grader's resources, activity and summary inside the emulator container, checks that the resources the client created are listed and that the management, blob and Key Vault requests are in the log, and [verifies the hash chain](grader-interface.md#verify-the-chain),
8. removes the two containers and the network, on success, failure and interruption. Their names start with `gs-sandbox-`, and the script removes nothing it did not create.

It writes `dist/sandbox-profile/report.json` and `report.md` and exits non-zero when a step fails or a threshold is exceeded. `--help` lists the options, among them `--memory`, `--cpus`, `--pids-limit`, `--user` and `--runtime`.

## What it proves and what it does not

It proves, for the image and workload of that run:

- The emulator starts and answers on a read-only root file system, as a non-root user, without capabilities, within the limits, and was not stopped for memory.
- The management API, Blob storage and Key Vault are usable from a second container on a network without a route out.
- A client on that network cannot reach an outside address or resolve an outside name.
- The emulator did not try to open a TCP connection or send a UDP datagram during the run, to any destination including loopback. The kernel keeps these counters per network namespace, and the emulator process cannot change them.
- The grader interface saw the requests, and its log is an intact chain.

It does not prove:

- That the emulator makes no outbound call whatever is deployed. A resource that names a target, such as an Event Grid webhook subscription or a Logic Apps `Http` action, makes the emulator connect to it; under this profile the attempt fails because the network has no route. The workload deploys no such resource. [Network behaviour](../security/network-behaviour.md) lists every such path.
- Anything about protocols other than TCP and UDP. With all capabilities dropped the process cannot open raw sockets.
- That the limits fit a larger workload. Memory grows with stored resources, blobs and activity entries, all of which are held in memory.
- Isolation of the emulator from an agent. The check runs the client under the same restrictions but does not attack the emulator. See [what the grader interface does not protect against](grader-interface.md#what-it-does-not-protect-against).
- Behaviour under another runtime. `--runtime runsc` passes a runtime such as gVisor to both containers, but no run under gVisor has been made yet, and CI does not run one.
- That an internal Docker network is the isolation your framework uses. The egress result depends on the network having no route out, which Docker provides for `--internal` networks.

## Not available under this profile

Everything that needs the Docker engine. These features require `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` and the Docker socket, which the profile does not provide; the resources are still accepted and stored as records:

- running the code of Function Apps, web apps and Container Apps from container images, and the Container Apps ingress listener,
- the Durable Task Scheduler for Function Apps,
- Databricks job runs,
- container groups (`Microsoft.ContainerInstance`),
- Linux virtual machines and their extensions,
- AKS clusters.

Also unavailable, for reasons of the profile itself:

- calls to targets outside the network, such as webhook deliveries, `Http` workflow actions, API Management backends and an Azure OpenAI proxy endpoint,
- state persistence with `GLOBALSTACK_STATE_DIR`, unless you mount a writable volume at that path,
- Cosmos DB and database-backed PostgreSQL or MySQL resources, unless a database server is attached to the same network and named in the variables that [Configuration](../configuration.md) lists.

The last two were not exercised by the check.
