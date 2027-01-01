# Sandbox profile

Evaluation frameworks run the services of a task inside hardened sandboxes: no outbound network, a non-root user, a read-only root file system, no added capabilities, no Docker socket, declared CPU and memory limits, and ports above 1024. This page gives the flags under which the GlobalStack container image runs that way, the startup time and memory measured under them, and what the check behind the numbers proves.

`scripts/evaluation/sandbox-profile.mjs` runs the check. The `Sandbox profile` workflow builds the image and runs it on every pull request and on every push to `main`, and attaches the report.

## The profile

```bash
docker network create --internal --opt com.docker.network.bridge.gateway_mode_ipv4=isolated eval-net
export GLOBALSTACK_GRADER_TOKEN="$(openssl rand -hex 32)"
docker run --pull never --detach --name globalstack --network eval-net \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,nodev,size=16m \
  --cap-drop ALL --security-opt no-new-privileges \
  --memory 512m --memory-swap 512m --cpus 1 --pids-limit 256 \
  --no-healthcheck \
  --env GLOBALSTACK_ALLOWED_HOSTS=globalstack \
  --env GLOBALSTACK_TLS_PORT=4771 \
  --env GLOBALSTACK_TLS_DIR=/tmp/globalstack-tls \
  --env GLOBALSTACK_AZURE_PROXY=strict \
  --env GLOBALSTACK_GRADER_PORT=10020 \
  --env GLOBALSTACK_GRADER_TOKEN \
  "$IMAGE"
```

`IMAGE` is the emulator image, for example one built with `docker build -t globalstack:local -f templates/emulator/Dockerfile .`. The [grader interface](grader-interface.md) is not part of release 0.1.4 or earlier.

| Flag | Why |
|---|---|
| `--network eval-net`, created with `--internal` and `gateway_mode_ipv4=isolated` | The network has no route out, and the host has no address on it. With `--internal` alone, containers can still connect to services the host listens on through the network's gateway address; the gateway option needs Docker Engine 28 or later. Other containers on it reach the emulator by name. No port is published; `docker run --network none` would leave no way to reach the emulator at all. |
| `--read-only` | The image needs no writable root file system. State is in memory. |
| `--tmpfs /tmp:...` | The only path the emulator writes. The HTTPS listener keeps its certificate and key in `GLOBALSTACK_TLS_DIR`, and the IoT Hub MQTT listener stores its generated TLS certificate and key in a new directory under `/tmp` at start. Without the mount the HTTPS listener cannot store its certificate and the start fails. Without the mount and without the three HTTPS variables, the emulator still starts, logs `IoT Hub MQTT endpoint not started` and runs without that one listener. `GLOBALSTACK_IOTHUB_MQTT_PORT=off` removes the need for the mount. |
| `--cap-drop ALL`, `--security-opt no-new-privileges` | The process needs no capability. Every port is above 1024. |
| no `--user` | The image already runs as `node`, uid 1000. Pass `--user <uid>:<gid>` for another non-root user; nothing in the image has to be owned by it. |
| `--memory`, `--memory-swap`, `--cpus`, `--pids-limit` | Declared limits. The measurements below were taken under them. |
| `--no-healthcheck` | The image's health check connects to the management API on loopback every 10 seconds. The script counts its own loopback probes separately. Leave it on if your framework waits for the health status. |
| `GLOBALSTACK_ALLOWED_HOSTS=globalstack` | Lets clients call the management API as `http://globalstack:4770`. Without it a request under a container name gets `403 HostNotAllowed`; see [which hostnames are accepted](../endpoints.md#which-hostnames-are-accepted). |
| `GLOBALSTACK_TLS_PORT`, `GLOBALSTACK_TLS_DIR`, `GLOBALSTACK_AZURE_PROXY=strict` | Let unmodified clients in other containers use Azure host names over HTTPS through the emulator's proxy, which refuses every host it does not answer for. See [Clients in another container](container-networking.md). Leave the three out if your clients set the `Host` header themselves. |
| `GLOBALSTACK_GRADER_PORT`, `GLOBALSTACK_GRADER_TOKEN` | Turn the grader interface on. The token is passed by name, so it does not appear in the command line. |

Nothing else is needed: no volume, no Docker socket, no published port, no added capability.

### Reaching it from another container

- **Management API**: `http://globalstack:4770` with `Authorization: Bearer globalstack-local-token`. The image binds every listener to `0.0.0.0`, so all ports answer on the internal network. `/_globalstack/health` is the readiness route.
- **Azure host names over HTTPS**: set `HTTPS_PROXY=http://globalstack:4770` in the client container and trust the certificate from `http://globalstack:4770/_globalstack/tls/certificate`. Unmodified clients then reach `https://management.azure.com`, `https://mystore.blob.core.windows.net` and `https://myvault.vault.azure.net` on the emulator. [Clients in another container](container-networking.md) has the variables, a Compose example and the list of verified clients.
- **Data planes over plain HTTP**: connect to the same container name on the service's port and send the Azure hostname of the resource in the `Host` header, for example `Host: mystore.blob.core.windows.net` on port 10000 or `Host: myvault.vault.azure.net` on port 10003. See [how `Host` header routing works](../endpoints.md#how-host-header-routing-works). Azure hostnames are always accepted, so `GLOBALSTACK_ALLOWED_HOSTS` does not have to list them.
- **Grader**: the grader listener stays on `127.0.0.1` inside the container, so no other container reaches it. The check reads it with `docker exec`. For a grader in a container of its own, attach the emulator to a second internal network that the agent is not on and set `GLOBALSTACK_GRADER_HOST` to the emulator's address on that network, as the [deployment advice](grader-interface.md#deployment-advice) says.

[Inspect](inspect.md) has a Compose file with this profile for the Inspect evaluation framework, with the agent in a second container.

What remains open: protocols other than HTTPS, such as Service Bus over AMQP, do not go through the proxy, and this check runs only Node.js and the Azure SDK for JavaScript HTTP pipeline this way. [Clients in another container](container-networking.md#what-was-verified) lists what was verified and what was not, and [Verified clients in a second container](second-container-clients.md) covers the Azure CLI, Bicep, Terraform and the Azure SDK for Python.

## Measured

Measured on 2026-12-11 on a 4 vCPU, 31 GiB Linux x64 virtual machine with Docker Engine 29 and the default `runc` runtime, with the flags above, over six runs. The image held the sources of the commit that added the HTTPS proxy steps to the workload.

| Measurement | Value | Default threshold |
|---|---|---|
| Startup: `docker run` called to first `200` from `/_globalstack/health` | 1.2 to 1.4 s | 4000 ms (`--max-startup-ms`) |
| Memory, idle, 2 s after the first healthy answer | 54 to 55 MiB | 128 MiB (`--max-memory-mib`) |
| Memory after the workload | 59 to 60 MiB | 128 MiB |
| Memory, cgroup peak including page cache | 64 to 65 MiB | not checked |
| Image size, uncompressed | about 290 MiB (image built by the CI job) | not checked |

The startup time includes the time Docker takes to create and start the container. Memory is what `docker stats` reports, which leaves out inactive page cache. The numbers describe that machine and that workload; the report of each CI run holds the numbers for its runner. The CI job raises the startup threshold to 8000 ms because shared runners start containers more slowly.

## What the check does

```bash
npm ci --ignore-scripts --prefix scripts/evaluation/sandbox-client
docker build -t gs-sandbox-profile:local -f templates/emulator/Dockerfile .
node scripts/evaluation/sandbox-profile.mjs gs-sandbox-profile:local --client-modules scripts/evaluation/sandbox-client/node_modules
```

The script needs Docker and Node.js and has no dependencies. `--client-modules` names the `node_modules` folder that holds the client's Azure SDK package; it is mounted read-only into the client container only. Without the option that step is skipped. The script never pulls an image. It:

1. creates an internal network and starts the emulator on it with the flags above and a random grader token,
2. polls `/_globalstack/health` over loopback with docker exec from the first attempt and records the time to the first healthy answer,
3. samples memory with `docker stats`, idle and again during and after the workload,
4. starts a second container from the same image on the same network, with the same restrictions, and pipes it a Node.js script. That client creates a resource group, a storage account, a Key Vault, a managed identity, a virtual network, an App Configuration store and a Log Analytics workspace through the management API, uploads and reads a blob with a Shared Key signature, and sets and reads a Key Vault secret, each on the plain HTTP port with a `Host` header,
5. has that client repeat the management, blob and Key Vault requests as HTTPS requests to the Azure host names, with TLS verification on. The client sets nothing per request: the proxy and the trusted certificate come from the variables of [Clients in another container](container-networking.md), and the certificate was fetched from the emulator's certificate route before the workload started. It also signs in at `login.microsoftonline.com`, reads the secret with the built-in `fetch` and with the Azure SDK for JavaScript HTTP pipeline that the client supplies, and checks that an App Configuration host name reaches its data plane,
6. has the client ask the proxy for an outside name and an outside address, which must be refused with `403`, and try to connect to an outside address, resolve an outside name and connect to the grader port, all of which must fail,
7. reads `/proc/1/status` and `/proc/net/snmp` in the emulator container: the process must be non-root with no effective capability, and the network namespace must count one TCP active open per health probe and zero sent IPv4 UDP datagrams,
8. reads the grader's resources, activity and summary inside the emulator container, checks that the resources the client created are listed and that the management, blob and Key Vault requests are in the log, and [verifies the hash chain](grader-interface.md#verify-the-chain),
9. removes the two containers and the network, on success, failure and interruption. Their names start with `gs-sandbox-`, and the script removes nothing it did not create.

It writes `dist/sandbox-profile/report.json` and `report.md` and exits non-zero when a step fails or a threshold is exceeded. `--help` lists the options, among them `--memory`, `--cpus`, `--pids-limit`, `--user`, `--runtime` and `--client-modules`.

## What it proves and what it does not

It proves, for the image and workload of that run:

- The emulator starts and answers on a read-only root file system, as a non-root user, without capabilities, within the limits, and was not stopped for memory.
- The management API, Blob storage and Key Vault are usable from a second container on a network without a route out, both on the plain HTTP ports and as HTTPS requests to their Azure host names through the proxy, with the certificate verified.
- The proxy refused the outside host and address used by the client.
- A client on that network cannot reach an outside address or resolve an outside name.
- The TCP active-open count matched the number of loopback health probes. The IPv4 UDP datagram counter was zero. These are network namespace counters for the measured workload.
- The grader interface saw the requests, and its log is an intact chain.

It does not prove:

- That the emulator makes no outbound call whatever is deployed. A resource that names a target, such as an Event Grid webhook subscription or a Logic Apps `Http` action, makes the emulator connect to it; under this profile the attempt fails because the network has no route. The workload deploys no such resource. [Network behaviour](../security/network-behaviour.md) lists every such path.
- Anything about protocols other than TCP and UDP. With all capabilities dropped the process cannot open raw sockets.
- That the limits fit a larger workload. Memory grows with stored resources, blobs and activity entries, all of which are held in memory.
- Isolation of the emulator from an agent. The check runs the client under the same restrictions but does not attack the emulator. See [what the grader interface does not protect against](grader-interface.md#what-it-does-not-protect-against).
- Behaviour under another runtime. `--runtime runsc` passes a runtime such as gVisor to both containers, but no run under gVisor has been made yet, and CI does not run one.
- That the host is unreachable on every address and protocol. The check does not probe the host; the gateway option removes the host's IPv4 address from the network, and IPv6 and engines older than 28 are not covered. The [Inspect isolation task](inspect.md) probes the gateway address.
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
