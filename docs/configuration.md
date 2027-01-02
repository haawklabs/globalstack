# Configuration

GlobalStack is configured with environment variables. Set them before you start the emulator:

```bash
GLOBALSTACK_BLOB_PORT=11000 GLOBALSTACK_ALLOWED_HOSTS=emulator.internal npx globalstack start
```

With Docker, pass them with `-e` or in the `environment` section of a Compose file.

Nothing is read from a configuration file. A variable that is not set uses the default in the tables below. All defaults were read from the code of version 0.1.0.

## Command-line flags

`npx globalstack start` has four flags. The first three take precedence over the matching variables:

| Flag | Same as |
|---|---|
| `--port <n>` | `GLOBALSTACK_ARM_PORT` |
| `--host <address>` | `GLOBALSTACK_HOST`, `GLOBALSTACK_ARM_HOST` and `GLOBALSTACK_IMDS_HOST` together |
| `--random-ports` | Setting every port variable that is not already set to `0` |
| `--tls` | Setting `GLOBALSTACK_TLS_PORT` to `4771` when it is not set. See [HTTPS for the management API](#https-for-the-management-api) |

## Listeners

| Variable | Default | Effect |
|---|---|---|
| `GLOBALSTACK_HOST` | `127.0.0.1` | Address every listener binds. The container image sets it to `0.0.0.0`. |
| `GLOBALSTACK_ARM_HOST` | value of `GLOBALSTACK_HOST` | Address the management API binds. |
| `GLOBALSTACK_IMDS_HOST` | value of `GLOBALSTACK_HOST` | Address the instance metadata service binds. VM containers must be able to reach it. |
| `GLOBALSTACK_ARM_PORT` | `4770` | Management API port. |
| `GLOBALSTACK_BLOB_PORT` | `10000` | Blob storage port. |
| `GLOBALSTACK_QUEUE_PORT` | `10001` | Queue storage port. |
| `GLOBALSTACK_TABLE_PORT` | `10002` | Table storage port. |
| `GLOBALSTACK_KEY_VAULT_PORT` | `10003` | Key Vault port. |
| `GLOBALSTACK_EDGE_PORT` | `10004` | Front Door and CDN port. |
| `GLOBALSTACK_KUBERNETES_PORT` | `10005` | AKS Kubernetes API port. |
| `GLOBALSTACK_SEARCH_PORT` | `10006` | AI Search port. |
| `GLOBALSTACK_API_MANAGEMENT_PORT` | `10007` | API Management gateway port. |
| `GLOBALSTACK_COGNITIVE_PORT` | `10008` | Azure OpenAI and Cognitive Services port. |
| `GLOBALSTACK_PORTAL_PORT` | `10010` | Local portal port. |
| `GLOBALSTACK_APP_INSIGHTS_PORT` | `10011` | Application Insights ingestion and query port. |
| `GLOBALSTACK_ENTRA_PORT` | `10012` | Entra authority port. |
| `GLOBALSTACK_GRAPH_PORT` | `10013` | Microsoft Graph port. |
| `GLOBALSTACK_STATIC_WEB_APPS_PORT` | `10014` | Static Web Apps port. |
| `GLOBALSTACK_IOTHUB_PORT` | `10015` | IoT Hub HTTPS API port. |
| `GLOBALSTACK_IMDS_PORT` | `10016` | Instance metadata service port. |
| `GLOBALSTACK_DATABRICKS_PORT` | `10017` | Databricks workspace API port. |
| `GLOBALSTACK_APP_CONFIGURATION_PORT` | `8483` | App Configuration port. |
| `GLOBALSTACK_EVENT_GRID_PORT` | `6010` | Event Grid port. |
| `GLOBALSTACK_FUNCTIONS_PORT` | `7071` | Functions and App Service port. |
| `GLOBALSTACK_CONTAINER_APPS_PORT` | `10018` | Container Apps ingress port. Opened only when `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS` is set. |
| `GLOBALSTACK_COSMOS_PORT` | `8081` | Cosmos DB port. Opened only when `GLOBALSTACK_COSMOS_POSTGRES_URL` is set. |
| `GLOBALSTACK_IOTHUB_MQTT_PORT` | `8883` | IoT Hub MQTT port (TLS). `off` disables the listener. |
| `GLOBALSTACK_AMQPS_PORT` | `5671` | AMQP over TLS for Service Bus and Event Hubs namespaces, routed by Azure host name. Opened only when the messaging emulators are enabled and the HTTPS listener is on. `off` disables the listener. See [Service Bus and Event Hubs messaging](services/README.md#service-bus-and-event-hubs-messaging). |

A port value of `0` binds a free port. See [Endpoints](endpoints.md) for what each listener serves.

`npm start` reads only `GLOBALSTACK_ARM_HOST` and `GLOBALSTACK_ARM_PORT`.

## HTTPS for the management API

The Azure CLI, Terraform providers and several SDK credential flows refuse plain HTTP. `globalstack start --tls` also serves the management API over HTTPS on port 4771. The listener is off by default.

| Variable | Default | Effect |
|---|---|---|
| `GLOBALSTACK_TLS_PORT` | not set | Port of the HTTPS listener. `--tls` sets it to `4771` when it is not set. `off` or empty disables the listener; `0` binds a free port. |
| `GLOBALSTACK_TLS_DIR` | `~/.globalstack/tls` | Where the generated certificate `globalstack-local.crt` and its key are kept. |
| `GLOBALSTACK_AZURE_PROXY` | off | `on` makes the management port an HTTPS proxy that answers for Azure hostnames, for tools such as azd, and passes other hosts through for callers on loopback. `strict` answers for the same hostnames and refuses every other host for every caller. Needs the HTTPS listener. See [azd](iac/azd.md) and [Clients in another container](evaluation/container-networking.md). |
| `GLOBALSTACK_TLS_CERT_FILE`, `GLOBALSTACK_TLS_KEY_FILE` | not set | Your own PEM certificate and key. Set both; nothing is generated. |

The certificate is created on first use and reused until 30 days before it expires, so a client that trusts it once keeps working. It is self-signed and is its own trust anchor: give the certificate file to the client as a trusted root (`REQUESTS_CA_BUNDLE` for the Azure CLI, `SSL_CERT_FILE` for Go tools such as Terraform, `NODE_EXTRA_CA_CERTS` for Node.js). It covers `localhost`, `127.0.0.1`, `::1` and the local hostnames `*.blob.localhost`, `*.queue.localhost`, `*.table.localhost` and `*.vault.localhost`, all of which the listener serves. The key never leaves your machine and nothing is added to the system trust store.

The ready message and the health response (`tls.port`, `tls.certificateFile`) say where the listener and the certificate are. In a container the root filesystem is read-only, so point `GLOBALSTACK_TLS_DIR` at a mounted volume or a tmpfs path. A client in another container reads the certificate, never the key, from `/_globalstack/tls/certificate` on the management port, and `globalstack env --for-container <emulator-host>` prints the variables it needs; see [Clients in another container](evaluation/container-networking.md).

## Persistent state

State is kept in memory unless a state directory is set. See [State format](state.md) for what the file holds.

| Variable | Default | Effect |
|---|---|---|
| `GLOBALSTACK_STATE_DIR` | unset | Directory for `state.json`. When set, the file is loaded at start, before any port listens, and written at intervals and on `SIGTERM` or `SIGINT`. The directory is created if it is missing. |
| `GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS` | `30` | Seconds between saves. A save is skipped when nothing changed. `0` saves only at shutdown. |

Control-plane state is saved: resource groups, resources, deployments, soft-deleted vaults and deleted API Management services. So are the contents of Blob, Queue and Table Storage, Key Vault secrets, keys and certificates, App Configuration key-values, committed registry objects, Search indexes and documents, and Digital Twins graphs. The contents of other services, such as Service Bus messages or Event Hubs events, start empty after a restart. Cosmos DB documents are not in the file; they stay in the PostgreSQL backend. Resources backed by a container are started again at load. All state saved to `state.json` is in that one file, so large blobs make each save slower.

The start stops with an error when the directory cannot be created or written. A state file from a newer format version stops the start with an error and is left as it is. Changes made after the last save are lost if the process is killed.

## Compile cache

`globalstack start` keeps the code that Node.js compiled in `~/.globalstack/compile-cache`, so that later starts are faster. The folder holds no state and no request data, and you can delete it at any time. The other commands, the container image, `npm start` and `npm run hybrid:emulator` do not write it.

Node.js runs what it finds there, so GlobalStack creates the folder for your user only. It starts without the cache, and says nothing, when:

- `HOME` is not set, or the folder cannot be created or written,
- your home directory, `~/.globalstack` or the folder belongs to another user or can be written by the group or by others,
- `~/.globalstack` or the folder is a symbolic link,
- it runs on Windows.

Tools such as the Azure CLI can create `~/.globalstack` first, with group write access on some systems. `chmod go-w ~/.globalstack` turns the cache on again.

| Variable | Effect |
|---|---|
| `NODE_DISABLE_COMPILE_CACHE=1` | No cache and no folder. |
| `NODE_COMPILE_CACHE=<directory>` | Node.js uses this directory instead, without the checks above. |

## Grader interface

For evaluations in which an agent uses the emulator and a grader checks the result. Off unless the port is set. See [Grader interface](evaluation/grader-interface.md).

| Variable | Default | Effect |
|---|---|---|
| `GLOBALSTACK_GRADER_PORT` | unset | Port of the grader listener. Unset, empty or `off` leaves it off. `0` binds a free port. `--random-ports` does not set it. |
| `GLOBALSTACK_GRADER_TOKEN` | unset | Bearer token for every grader request, at least 32 printable characters without spaces. The start stops with an error when the port is set and the token is missing or shorter. |
| `GLOBALSTACK_GRADER_HOST` | `127.0.0.1` | Address the grader listener binds. It does not follow `GLOBALSTACK_HOST` or `--host`. |
| `GLOBALSTACK_GRADER_ACTIVITY_LIMIT` | `200000` | Most activity entries kept in memory; a request is two entries, or three when its client left early. |
| `GLOBALSTACK_GRADER_ACTIVITY_BYTES` | `33554432` | Most bytes of activity entries, as JSON. |
| `GLOBALSTACK_MAX_INFLIGHT_BYTES` | `16777216` | Most bytes of request bodies the agent-facing listeners hold at once, and so the largest body they accept. Applies only with the grader interface on. See [Limits on bodies and connections](evaluation/threat-model.md#limits-on-bodies-and-connections). |
| `GLOBALSTACK_STORED_RECORD_BYTES` | `33554432` | Most bytes that stored resource groups, resources and deployment records take, by an estimate of their memory. Applies only with the grader interface on. See [Limits on stored records](evaluation/threat-model.md#limits-on-stored-records). |
| `GLOBALSTACK_GRADER_ACTIVITY_FULL` | `refuse` | What a full activity log does: `refuse` answers further requests on the agent-facing listeners with `503` and carries none out; `drop` removes and counts the oldest entries. |
| `GLOBALSTACK_GRADER_SNAPSHOT_LIMIT` | `16` | Most named snapshots the grader keeps in memory. `0` turns snapshots off. |
| `GLOBALSTACK_INDEX_GROUPS` | `auto` | Starting on the third group lookup at 1,024 or more resources, index up to 2,048 records per lookup. Reads scan until the index is complete. Inserts, replacements and deletes restart an unfinished build. Clearing or restoring resets this count. Set to `1` for immediate indexing or `0` to keep scans. Uses extra memory for group membership. Raw map writes revert to scanning until the map is cleared. Store-owned IDs are fixed as each record enters the index. |
| `GLOBALSTACK_GRADER_DEFER_IDENTITY` | `1` | By default, after reset or restore, the first Entra or Graph request starts a fresh directory and the first IMDS request starts its own identity service. Set to `0` to prepare both authorities during reset and avoid this first-request latency. Initial startup, Docker workloads and Entra data-plane trust keep eager initialization. |
| `GLOBALSTACK_ALLOW_AGENT_ADMIN` | unset | With the grader on, `/_globalstack/state`, `/_globalstack/check`, `/_globalstack/calls` and `/_globalstack/policy/report` on the management API and the portal's data routes answer `403`. `1` keeps them open. `/_globalstack/snapshots` and `/_globalstack/preflight` are closed either way. Without the grader this variable does nothing. |

## Evaluation profile

| Variable | Default | Effect |
|---|---|---|
| `GLOBALSTACK_EVALUATION_PROFILE` | unset | Serves only what one evaluation workload needs and refuses the rest. `private-storage` is the only profile. Unset, empty or `off` serves everything. Any other value stops the start. It works with and without the grader interface. See [Evaluation profiles](evaluation/evaluation-profiles.md). |

## Deployment template limits

These are fixed, for every deployment, validation and what-if request. A few are stricter in evaluation mode, which is when the [grader interface](evaluation/grader-interface.md) is enabled. A template that passes one is refused with `400 InvalidTemplate`, a message that names the limit, and no resource written.

These are the limits Azure documents:

| Limit | Value | Counted over |
|---|---|---|
| Parameters, variables, outputs | 256, 512, 64 | One template |
| Resources | 800 | One template. A nested template has its own 800 |
| Length of an expression | 24,576 characters | One expression |
| Nested templates | 5 levels | Below the template of the request |

These are limits of the emulator, which Azure does not document. They bound the work of the templates and policies below, not of every request:

| Limit | Value | Counted over |
|---|---|---|
| Size of one evaluated value | 4 MiB | One result, as compact JSON |
| Objects and arrays | 32 MiB | One result, or the expanded template: 56 bytes for an array, 32 for an object, 40 for a property and 8 for each array slot that integer property names take. The slots also have the limit of the [request limits](evaluation/threat-model.md#request-limits) |
| Size of the expanded template | 4 MiB | Parameter values, resources and outputs of one template, as compact JSON. A nested template has its own 4 MiB |
| Intermediate values | 32 MiB | Everything the evaluation makes on the way and the arguments of functions that combine values, nested templates included, plus 16 bytes for each value and the bytes for objects and arrays above |
| Evaluation steps | 2,000,000 | All expressions, loops and nested templates of the request. A function takes steps for what it reads as well as for what it makes |
| Nesting | 128 levels in an evaluated value, 256 in an expression, 512 in evaluation | One value or expression; for evaluation, values and expressions that need each other |

The size of the expanded template is the emulator's own measure and not Azure's. Azure documents 4 MB for a template and 1 MB for each resource definition, both after compression; the emulator counts uncompressed JSON, so it can refuse a large repetitive template that Azure accepts, and it has no separate limit for one resource.

These apply only in evaluation mode and are stricter than Azure, so a deployment that Azure accepts can be refused there:

| Limit | Value | Counted over |
|---|---|---|
| Resources | 800 | The request, nested templates included |
| Size of the expanded templates | 4 MiB | The request, nested templates included |
| Number of values | 250,000 | One result, and the expanded templates of the request |

The reason is that deployments and the grader share one process. Without the shared count, in a process with a 256 MiB heap on a busy machine, 2,400 resources in three nested templates kept the grader waiting for about 15 seconds, and 9,600 for more than a minute. A template of 3.5 MB with about 250,000 small objects ended a process with a 256 MiB heap.

The size of a result is that of the value a function returns, not of its arguments: a union of equal lists counts once. Values written out in the template count like evaluated ones, and a value used in several places counts each time. Intermediate values have a limit of their own, so a deployment may make more than 4 MiB on the way to a result that fits. The [request limits](evaluation/threat-model.md#request-limits) come first: they refuse a request body, and the text given to `json()`, that nests deeper than 128 levels or holds too many values, although it is smaller than 4 MiB.

Resources are written in a second pass that evaluates `reference()`. It has the steps again, and there each resource has the limit on intermediate values by itself. A resource that one body reads many times with `reference()` is read and counted once for that body. An expression that passes a limit only in this pass fails the deployment with the same answer, after some resources were written; the deployment is recorded as `Failed`.

A step was calibrated to about one microsecond of processor time. In the slowest function measured it took two, so 2,000,000 steps took up to 4 seconds. The slowest accepted template tried took 8 seconds, with both passes near the limit, in a process with a 256 MiB heap on a busy machine; policies and the deployments they start come on top. The slowest request found with them took 25 seconds there, about 13 of them processor time.

### Limits on Azure Policy

- An expression in a policy may have 81,920 characters, the length Azure documents.
- The policies have 2,000,000 steps, apart from those of the deployment. Without the grader each resource has them for itself. In evaluation mode the policies of a whole request share them, and a deployment has them again for its second pass. That is stricter than Azure: 800 network security groups under 25 and under 50 small policies used 0.9 and 1.7 million steps in each pass and were accepted, so more or heavier policies on as many resources are refused.
- The limits on values are those above, with at most 250,000 values in evaluation mode or not.
- A policy that passes a limit refuses the write, whatever its effect, because nobody can tell whether the resource complies. This is not a policy denial: the answer is `400` with the code `GlobalStackPolicyEvaluationLimit`, for a deployment too, and a message that names the policy, its assignment and the limit. An assignment with `DoNotEnforce` and an exempt resource are not evaluated for a write. A compliance query reports a policy that passes a limit as `Error`, and an exempt resource as `Exempt`. The policies of one query share the steps, so after a heavy policy light ones can be reported as `Error` too.
- In evaluation mode the deployments that `deployIfNotExists` starts in one request share the limits of one deployment, 800 resources in total, and one budget for the policies they evaluate, apart from that of the request. One that does not fit is recorded in `GET /_globalstack/policy/events`, which then needs the grader token, as `Failed` with the policy, the assignment, the resource and the limit, and is not tried again. Of two remediations with 500 resources each in one request, the second fails, although it fits alone. A remediation is refused before it writes anything, unless it passes a limit only in its second pass: then the resources it wrote until then stay. Without the grader each has the limits of a deployment.

## Request filtering

| Variable | Default | Effect |
|---|---|---|
| `GLOBALSTACK_OUTBOUND` | `open` with the Azure gateway restriction, or `local` with the grader | Which destinations the emulator may call because a deployed resource names them (Event Grid webhooks, Logic Apps `Http` actions, Data Factory Web and HTTP copy activities, API Management backends). When unset, API Management and Front Door refuse unresolved backends on recognized Azure domains before DNS lookup. Explicit `open` lifts that restriction. Choose `local` for loopback and local listeners, `deny` to block outbound calls, or `allow:<list>` to permit only listed host names, `*.suffix` patterns, IP addresses and CIDR ranges, each optionally with `:port`. Link-local and metadata addresses (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`) and the grader port are refused in every mode unless an address entry of an allow list names them. A value that is not valid stops the start. Destinations named by other variables on this page are not filtered. See [Network behaviour](security/network-behaviour.md#outbound-policy). |
| `GLOBALSTACK_ALLOWED_HOSTS` | empty | Comma-separated extra hostnames accepted in the `Host` header. `*.example.test` matches a suffix, `*` accepts any name. Loopback names, IP addresses and Azure service hostnames are always accepted. |
| `GLOBALSTACK_ALLOWED_ORIGINS` | empty | Comma-separated browser origins, such as `https://app.example.test`, that may call the emulator. Pages on loopback and on allowed hosts are always accepted. `*` accepts any origin. |

## Request limits

A JSON request body may be nested 128 levels deep and hold 250,000 objects, arrays and strings and 250,000 numbers, or 2,000,000 numbers where the service takes vectors. Objects with integer property names have a further limit. These limits have no setting. See [Request limits](evaluation/threat-model.md#request-limits) for the answers and the limits on compressed telemetry and RSA keys.

While the grader interface is enabled, Data Factory runs have limits that Azure does not have, and web application firewall rules have a smaller budget for a request. See [Data Factory runs](evaluation/threat-model.md#data-factory-runs) and [Firewall rules](evaluation/threat-model.md#firewall-rules).

## Local identity

| Variable | Default | Effect |
|---|---|---|
| `GLOBALSTACK_AZURE_SUBSCRIPTION_ID` | `00000000-0000-0000-0000-000000000000` | The one subscription the emulator serves. Requests for another subscription get `403`. |
| `GLOBALSTACK_AZURE_TENANT_ID` | `00000000-0000-0000-0000-000000000000` | Tenant of the local identity. |
| `GLOBALSTACK_AZURE_CLIENT_ID` | `11111111-1111-1111-1111-111111111111` | Client ID accepted by the token endpoint. |
| `GLOBALSTACK_AZURE_CLIENT_SECRET` | `globalstack` | Client secret accepted by the token endpoint. |
| `GLOBALSTACK_AZURE_OBJECT_ID` | `22222222-2222-2222-2222-222222222222` | Object ID of the local identity. |
| `GLOBALSTACK_AZURE_ACCESS_TOKEN` | generated | Replaces the token that the token endpoint returns. The fixed value `globalstack-local-token` is accepted either way. |
| `GLOBALSTACK_ARM_TENANT_ID` | `00000000-0000-0000-0000-000000000000` | Tenant named in the Key Vault authentication challenge. Falls back to `ARM_TENANT_ID`. |

When a `GLOBALSTACK_AZURE_*` identity variable is not set, the emulator falls back to the matching `ARM_*` variable and then the matching `AZURE_*` variable, for example `ARM_SUBSCRIPTION_ID` and then `AZURE_SUBSCRIPTION_ID`. If you have real Azure values exported in your shell, the emulator picks them up. Unset them or set the `GLOBALSTACK_AZURE_*` variable when you want the documented defaults.

None of these values is a secret. They exist so tools have something to send.

## Docker workloads

Some features start containers on your Docker host. They are off by default because access to the Docker socket is equal to root on the host.

| Variable | Default | Effect |
|---|---|---|
| `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS` | off | `1` or `true` lets the emulator start containers: local AKS clusters, Databricks job runs, container groups, Linux virtual machines from Canonical Ubuntu 22.04 or 24.04 images, and Function Apps, Container Apps and web apps that name a container image. Together with `GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y` it also serves Service Bus and Event Hubs namespaces from Microsoft's emulators. Without it those resources are records only. App images must already be in the local Docker image store; GlobalStack does not pull them. See [app workloads](services/README.md#app-workloads). |
| `GLOBALSTACK_MIN_FREE_DISK_GIB` | `2` | Free disk space, in GiB, that must be available before GlobalStack starts a workload container (apps, Databricks job runs, the Service Bus and Durable Task Scheduler backends). `0` turns the check off. A value that is not a non-negative number stops `globalstack start` when Docker workloads are enabled. |
| `GLOBALSTACK_DOCKER_SOCKET` | `/var/run/docker.sock` | Docker socket used for AKS clusters. They use only a local socket: a `DOCKER_HOST` that names a remote Docker (`tcp`, `ssh`, `http` or `https`) is refused unless this variable is set. An explicit `GLOBALSTACK_DOCKER_SOCKET` wins over `DOCKER_HOST`, also over one that names a remote Docker. A `unix://` or `npipe://` value of `DOCKER_HOST` does not change the socket. |
| `GLOBALSTACK_DOCKER_GID` | none, required by the override file | Compose only. Group ID that owns the Docker socket, used by `templates/docker-compose.globalstack-azure.docker-workloads.yml`. |
| `GLOBALSTACK_AKS_K3S_IMAGE` | `rancher/k3s:v1.29.2-k3s1` | Image for local AKS clusters. |
| `GLOBALSTACK_AKS_NODE_READY_ATTEMPTS` | `300` | How many times to poll for a cluster node to become ready. |
| `GLOBALSTACK_AKS_NOFILE_ULIMIT` | `1048576` | Open-file limit for cluster containers. |
| `GLOBALSTACK_DATABRICKS_SPARK_IMAGE` | `apache/spark:3.5.3-python3` | Image that runs Databricks job tasks. |
| `GLOBALSTACK_HEALTHCHECK_INTERVAL_MS` | `60000` | Interval between health checks of workload containers the emulator started. |
| `GLOBALSTACK_HEALTHCHECK_REPLACE_MS` | `3600000` | How long a workload container may stay unhealthy before it is replaced. |
| `GLOBALSTACK_NATIVE_DIAGNOSTICS` | off | `1` adds detail to worker provisioning errors. |

Enable Docker workloads only on a trusted, disposable host. See [Troubleshooting](troubleshooting.md#docker-workloads-are-disabled).

## Microsoft license terms

Microsoft's SQL Server image and its Service Bus and Event Hubs emulator images start only after you accept their license terms. GlobalStack never accepts them for you.

| Variable | Default | Effect |
|---|---|---|
| `GLOBALSTACK_ACCEPT_MICROSOFT_EULA` | not set | `Y` accepts the terms of each Microsoft image GlobalStack starts: the [SQL Server container image](https://learn.microsoft.com/sql/linux/sql-server-linux-configure-environment-variables), the [Service Bus emulator](https://github.com/Azure/azure-service-bus-emulator-installer/blob/main/EMULATOR_EULA.txt) and the [Event Hubs emulator](https://github.com/Azure/azure-event-hubs-emulator-installer/blob/main/EMULATOR_EULA.md). Read them before you set it. |

Without it, Service Bus and Event Hubs namespaces in `globalstack start` are management records with no messaging listener, and the Azure SQL engine, the isolated Service Bus backend and the support-agent scenario stop with an error that names the terms, and the generated Compose file passes `ACCEPT_EULA=N`, so those containers exit.

## Connect to Azure SQL

Set `GLOBALSTACK_SQL_PORT=1433` to enable encrypted SQL connections. Use `0` for a free port and read the assigned port from `globalstack status`. The listener binds to `127.0.0.1`. An unset port or `off` leaves it disabled.

Set `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` and accept the SQL Server image terms as described above. Prepare the pinned image in `packages/azure-data-plane/src/sql-server-image.mjs` and the workload host policy in [Network behaviour](security/network-behaviour.md). GlobalStack uses a private Docker bridge for each SQL server.

Deploy a `Microsoft.Sql/servers` resource with `administratorLogin` and `administratorLoginPassword`. Deploy a database under it and a firewall rule with both `startIpAddress` and `endIpAddress` set to `127.0.0.1`. Keep public network access enabled for this connection. Use the administrator and password from the deployment.

For Node.js with `mssql`, pass this connection string to `sql.connect`. Set `NODE_EXTRA_CA_CERTS` to the SQL certificate path printed by `globalstack start` **before** launching Node.js. The default path is `~/.globalstack/tls/globalstack-local.crt`. If you enabled SQL with an older certificate, trust the updated certificate.

```text
Server=tcp:demo.sql.localhost,1433;Database=orders;User Id=sqladmin;Password=<deployment password>;Encrypt=true;TrustServerCertificate=false;Connection Timeout=160
```

Replace `demo`, `orders` and `sqladmin` with the deployed names. If your system does not resolve the alias to `127.0.0.1`, use `Server=tcp:127.0.0.1,1433` and `User Id=sqladmin@demo`. Keep the connection string in private client configuration. The first connection can wait for the local backend to start and create the database.

State files and snapshots hold management resources. They omit SQL tables and rows. A restore opens empty databases for the restored resources. A reset removes the databases and their rows. Restarting the process also discards the rows.

### Connect to a Synapse dedicated SQL pool

Use the same SQL port, Docker settings and certificate. Deploy a workspace with `sqlAdministratorLogin` and `sqlAdministratorLoginPassword`. Enable public network access and add a workspace firewall rule that allows `127.0.0.1`. Deploy a dedicated SQL pool in that workspace.

Connect to `<workspace>.synapse.localhost` on the configured SQL port. Set the database to the pool name and use the workspace administrator credentials. If you use `<workspace>.sql.azuresynapse.net`, route it to loopback and configure your client to verify the local alias in the emulator certificate. The serverless endpoint is refused.

Each workspace uses its own SQL Server engine. Distribution, data warehouse units, workload management and syntax specific to dedicated pools are outside the SQL engine's scope. Pool updates preserve rows. Deleting a pool or workspace removes its data.

## Connect to Azure Cache for Redis

Set `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` and `GLOBALSTACK_REDIS_PORT=6380`. Use `0` for a free port and read it from `globalstack status`. The listener binds to `127.0.0.1`. An unset port or `off` leaves it disabled.

Prepare the `local-redis` image pinned in `packages/core/src/azure-tier1-capabilities.mjs`. Deploy a classic cache with public network access and access key authentication enabled. If the cache has firewall rules, allow `127.0.0.1`. Read either key with `listKeys` and provide it privately through `REDISCLI_AUTH`.

```sh
redis-cli --tls --cacert ~/.globalstack/tls/globalstack-local.crt --sni demo.redis.localhost -h 127.0.0.1 -p 6380 PING
```

Replace `demo` with the cache name. Use the certificate path printed by `globalstack start` if you set `GLOBALSTACK_TLS_DIR`. Leave the user unset or use `default`. The first connection starts the cache container. Reconnect after key rotation. The listener serves TLS only, even when the cache enables its non-TLS port.

Cache values live in memory. State files and snapshots omit them. Cache deletion, reset and shutdown discard the values and remove the affected containers.

## Backends for data planes

| Variable | Default | Effect |
|---|---|---|
| `GLOBALSTACK_COSMOS_POSTGRES_URL` | not set | PostgreSQL connection string that stores Cosmos DB items. The Cosmos DB listener starts only when this is set. |
| `GLOBALSTACK_POSTGRES_ENDPOINT` | `postgres://globalstack:globalstack@127.0.0.1:5432/postgres` | PostgreSQL server behind Azure Database for PostgreSQL resources. The Compose file points it at its `local-postgres` service. |
| `GLOBALSTACK_MYSQL_ENDPOINT` | `mysql://globalstack:globalstack@127.0.0.1:3306/globalstack` | MySQL server behind Azure Database for MySQL resources. The Compose file points it at its `local-mysql` service. |
| `GLOBALSTACK_MYSQL_ADMIN_USER` | `root` | MySQL administrator used to create databases and users. |
| `GLOBALSTACK_MYSQL_ROOT_PASSWORD` | `globalstack-root` | Password of that administrator. |
| `GLOBALSTACK_STORAGE_ENDPOINT_SUFFIX` | not set | DNS name that replaces `core.windows.net` in the storage endpoints of every management API response, for example `localhost`. The endpoints then use the scheme and port the caller used for the management API. See [storage hostnames under a local suffix](endpoints.md#storage-hostnames-under-a-local-suffix). |
| `GLOBALSTACK_AZURE_STORAGE_ACCOUNT_KEY` | the public Azurite development key | Account key used for a storage account that has no keys of its own in the emulator. |
| `GLOBALSTACK_LOCAL_MODELS_URL` | not set | URL of a local model server. Needed for Azure OpenAI responses from local models and for semantic ranking in AI Search. |
| `GLOBALSTACK_LANGUAGE_PII_URL` | not set | URL of a Microsoft Presidio analyzer that serves Azure AI Language PII detection. |
| `GLOBALSTACK_FUNCTIONS_WORKERS_FILE` | not set | JSON file that binds deployed Function Apps to Functions hosts you run yourself. Format: `[{"appResourceId": "...", "origin": "http://127.0.0.1:8080"}]`. |
| `GLOBALSTACK_STATIC_WEB_APPS_API_ORIGIN` | not set | Where Static Web Apps sends `/api/*` requests when the site has no linked Function App, for example a `func start` host. |
| `GLOBALSTACK_APP_SERVICE_HTTPS_ONLY` | on | `0` stops App Service sites with `httpsOnly` from redirecting plain HTTP requests. The local listener is plain HTTP, so set this unless you put TLS in front. |
| `GLOBALSTACK_APP_INSIGHTS_INGESTION_ENDPOINT` | the local Application Insights listener | Ingestion endpoint written into Application Insights connection strings. |

### Azure OpenAI

| Variable | Default | Effect |
|---|---|---|
| `GLOBALSTACK_OPENAI_PROXY_ENDPOINT` | not set | Forward requests for every local OpenAI account to this real Azure OpenAI endpoint. This sends data to Azure and is billed there. |
| `GLOBALSTACK_OPENAI_PROXY_KEY` | not set | API key for the proxy endpoint. |
| `GLOBALSTACK_OPENAI_PROXY_CREDENTIAL` | not set | `managed-identity` uses the host's identity for the proxy endpoint in place of a key. |
| `GLOBALSTACK_OPENAI_PROXY_CLIENT_ID` | not set | Client ID of the managed identity to use. |
| `GLOBALSTACK_OPENAI_PROXY_DEPLOYMENTS` | `{}` | JSON object for the proxy's deployments. |
| `GLOBALSTACK_OPENAI_PROXY_ACCOUNTS` | `{}` | JSON object that maps an account subdomain to its own proxy settings. |
| `GLOBALSTACK_OPENAI_CASSETTE_DIR` | not set | Directory of recorded responses. Setting it turns recording or replay on. |
| `GLOBALSTACK_OPENAI_CASSETTE_MODE` | `replay` | `record`, `replay` or `off`. |
| `GLOBALSTACK_OPENAI_SCRIPT` | not set | JSON file of [scripted answers](#scripted-answers). They are part of replay, so the start is refused together with a proxy endpoint or `record` mode. |
| `GLOBALSTACK_OPENAI_EXTRA_API_VERSIONS` | empty | Comma-separated API versions to accept in addition to the built-in list. |

Locally generated chat completions report zero cached tokens, and cassette replay preserves the recorded count.

#### Rate limits

A deployment allows 1,000 tokens and 6 requests per minute for each unit of `sku.capacity`, measured over the last 60 seconds. A request over a limit gets `429` with `retry-after` in seconds and `retry-after-ms` in milliseconds.

- As [Microsoft documents](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/quota), used tokens count and a high `max_tokens` reserves nothing. A request is admitted while the use is below the limit, so one large request passes and the next ones wait. Requests that run at the same time can pass the limit together.
- The prompt counts from admission and stays counted when the request fails later. Generated tokens count from the moment the answer is known, with all choices of `n`. A client that disconnects changes nothing.
- In proxy mode, the `usage` of the real answer counts. A streamed answer without `usage` counts by the text and tool calls it shows, so hidden reasoning tokens are missed. An answer with neither, or a single one above 128 MiB, counts its prompt only. For embeddings, GlobalStack counts the input itself.
- `x-ratelimit-remaining-tokens` includes the tokens of the answer itself, except in proxy mode for a stream or an answer above 128 MiB, whose headers are sent first.
- `x-ratelimit-reset-requests` and `x-ratelimit-reset-tokens` give the time until everything counted has left the 60 seconds, in whole seconds. Microsoft does not state the unit or the exact meaning. Whole seconds fit its examples.
- A deployment that is deleted and created again under the same name keeps its use of the last 60 seconds.

#### Request settings with a local model

A local model does not have every setting of an Azure model. A setting that would change the answer is passed to the model server or refused with `400` and code `GlobalStackLocalModelLimit`. GlobalStack cannot see whether the model server applies the penalties and `tool_choice`, so check that yours does. Proxy mode does not have these limits.

A chat answer of a local model and a recorded answer hold at most 128 MiB. A larger one gets `502`.

| Setting | With a local model |
|---|---|
| `frequency_penalty`, `presence_penalty` | Passed to the model server. |
| `logprobs`, `top_logprobs` in chat | Passed to the model server and returned, also when streaming. The values are those of the local model. Refused when the model server returns none, also for an empty answer or a tool call. |
| `n` from 2 to 128 | One call to the local model per choice, at most 4 at a time. A `seed` is raised by one for each further choice, or lowered by one when it is too close to the largest integer (2^53 - 1). The deployment's rate limit counts the generated tokens of every choice. |
| `parallel_tool_calls` | Passed to the model server. With `false`, only the first tool call is returned. The Responses API skips calls of functions that the request does not declare. |
| `logit_bias` | Refused unless empty: token numbers belong to the Azure model. |
| `functions`, `function_call`, `reasoning_effort`, `modalities`, `prediction`, `audio`, `data_sources`, `web_search_options`, `verbosity` | Refused, except for a default value such as `modalities: ["text"]` or `verbosity: "medium"`. |
| Responses API: `top_logprobs`, `include`, `background`, `reasoning`, `truncation`, `max_tool_calls`, `prompt`, `conversation`, `context_management`, `text.verbosity` | Refused, except for a default value such as `truncation: "disabled"`. |
| `encoding_format` in embeddings | `float` (the default) gives numbers and `base64` gives base64 of little-endian float32 values, whichever of the two the model server sends. |
| `user`, `store`, `metadata`, `service_tier`, `safety_identifier`, `prompt_cache_key`, `prompt_cache_retention` (Responses API), `user_security_context`, `include_obfuscation` in `stream_options` | Accepted. They do not change the generated answer. |

#### Recorded answers

- Recording the same request again adds its answer to the list of that request. Replay gives the answers in the order they were recorded and starts over after the last one. The position is counted per running emulator, and parallel requests each take the next answer.
- The first time a request is recorded after the emulator starts, its answer replaces those of an earlier session. Files of requests that are not sent again stay as they are, so use an empty directory for a clean recording. Let only one emulator record into a directory at a time.
- Each answer is a file of its own: `<key>.json` for the first, then `<key>.<session>.2.json` and so on, with the ID of the recording session. The first file names the session, so replay never reads repeats of another one.
- A file that was not written in the current recording format, version 1, is refused as `not a valid recording`.
- Errors of GlobalStack itself (codes that start with `GlobalStack`), `429` and `5xx` answers are not recorded.
- The rate limits of the deployment do not apply in replay, and the `x-ratelimit-*` headers are left out.

#### Scripted answers

`GLOBALSTACK_OPENAI_SCRIPT` names a file of rules that answer requests without a model, for example to test how an evaluation handles a wrong answer, malformed JSON or a `429`:

```json
{
  "rules": [
    {
      "when": { "deployment": "chat", "operation": "chat/completions", "contains": ["refund", "order 17"] },
      "answers": [
        { "text": "The refund is on its way." },
        { "json": { "score": 5 }, "delayMs": 200 },
        { "toolCalls": [{ "name": "find_order", "arguments": { "id": 17 } }] },
        { "status": 429, "retryAfter": 2 }
      ]
    },
    { "when": { "operation": "embeddings" }, "answers": [{ "text": "" }] }
  ]
}
```

- A scripted Responses answer can only continue a scripted response. With the `previous_response_id` of a recorded one it gets `400 previous_response_not_found`, so script or record a whole conversation.
- A request is looked up in the script first, then in the recordings if `GLOBALSTACK_OPENAI_CASSETTE_DIR` is set. Otherwise it gets `404 GlobalStackCassetteMiss`.
- The first rule that matches answers. Its answers go in order and start over after the last one. Requests sent at the same time each take one, in no fixed order. A request that fails validation takes no answer.
- Every part of `when` is optional, and `{}` matches every request. `operation` is `chat/completions`, `embeddings` or `responses`. `contains` is a text of at most 1,000 characters, or a list of at most 16 of them that must all occur in `messages` or `input`, each within one message or one embeddings input. The arguments and outputs of earlier tool calls count too; an output that is not a text is searched as JSON. Case counts, and there are no patterns. The `instructions` of a Responses request are not searched.
- An answer is at most 131,072 characters long as JSON, and the file is nested at most 128 levels deep and holds at most 250,000 objects, lists and texts together, and as many numbers and literals.
- An answer has exactly one of `text`, `json`, `toolCalls` or `status` (`429`, `500` or `503`, with an optional `retryAfter` in seconds). Each can have a `delayMs` of up to 60000. `arguments` is an object, or a string that is sent as written.
- Answers are sent as written: `max_tokens`, `stop`, `tools`, the response format and settings such as `reasoning_effort` do not change them. A request that asks for more than a script holds gets `400 GlobalStackLocalModelLimit` and takes no answer: `n` above 1 or `logprobs` in chat, and `top_logprobs`, `include` or `background` in the Responses API.
- An embeddings request gets a unit vector, with the requested or default number of dimensions, made from a hash of its text, whatever the `text`, `json` or `toolCalls` of the answer. Equal texts get equal vectors. The distance between two vectors says nothing about their texts.
- Ids, token usage and streaming are built as for a local model. No content filter runs: its fields always say `safe` and not filtered. Every scripted answer has the header `x-globalstack-backend: script`. A request that is refused before it takes an answer does not. The `model` field names the model of the deployment, but no model was called.
- A number in `json` or `arguments` that JavaScript cannot hold as written, such as `1e400` or `9007199254740993`, stops the start. Write such an answer as `text`, or `arguments` as a string.
- As usual in JSON, the last of two properties with the same name counts.
- The file is read once, at start. A mistake in it stops the start with a message that names the rule, such as `rules[1].answers[0]`, counted from 0.

The exact shape of the two JSON proxy variables is not yet verified here; see `packages/azure-data-plane/src/openai-backends.mjs`.

## Entra authority and Microsoft Graph

| Variable | Default | Effect |
|---|---|---|
| `GLOBALSTACK_ENTRA_TENANT_DOMAIN` | `globalstack.onmicrosoft.com` | Domain of the local tenant. |
| `GLOBALSTACK_ENTRA_LOCAL_USER` | `localdev` at the tenant domain | User principal name of the built-in local user. |
| `GLOBALSTACK_ENTRA_PUBLIC_URL` | not set | Public URL of the authority, for when clients reach it under another address. |
| `GLOBALSTACK_GRAPH_PUBLIC_URL` | not set | Public URL of the Graph listener, for the same case. |
| `GLOBALSTACK_ENTRA_EXTERNAL_ISSUERS_FILE` | not set | JSON file with federated issuers: `[{"issuer": "...", "jwks": {...}}]`. |
| `GLOBALSTACK_ENTRA_DATA_PLANE_TRUST` | off | `true` makes the data planes accept tokens issued by the local authority. |
| `GLOBALSTACK_ROLE_CHECKS` | off | `true` checks every management request against role assignments, and makes the data planes accept tokens of the local authority. It needs `GLOBALSTACK_AZURE_CLIENT_SECRET` with at least 32 random characters: this is the administrator, and the start fails without it. `globalstack-local-token` is refused. See [Role checks and limited identities](evaluation/role-checks.md). |

## Token trust files

By default the data planes use the simple local authentication described in [Endpoints](endpoints.md#authentication-on-data-planes). A trust file switches one data plane to signed tokens checked against role assignments. Each file is a JSON array of entries with `issuer`, `tenantId`, `subscriptionIds` and `jwks.keys` (public RS256 keys).

| Variable | Data plane |
|---|---|
| `GLOBALSTACK_STORAGE_TOKEN_TRUSTS_FILE` | Blob, Queue and Table storage |
| `GLOBALSTACK_KEY_VAULT_TOKEN_TRUSTS_FILE` | Key Vault. With this set, `globalstack-local-token` no longer grants secret access. |
| `GLOBALSTACK_SEARCH_TOKEN_TRUSTS_FILE` | AI Search |
| `GLOBALSTACK_COGNITIVE_TOKEN_TRUSTS_FILE` | Azure OpenAI and Cognitive Services |
| `GLOBALSTACK_APP_INSIGHTS_TOKEN_TRUSTS_FILE` | Application Insights and Log Analytics queries |
| `GLOBALSTACK_COSMOS_TOKEN_TRUSTS_FILE` | Cosmos DB |
| `GLOBALSTACK_DATABRICKS_TOKEN_TRUSTS_FILE` | Databricks workspace |

All default to not set. The storage and Key Vault files are described in `packages/azure-data-plane/README.md`.

## IoT Hub MQTT certificate

| Variable | Default | Effect |
|---|---|---|
| `GLOBALSTACK_IOTHUB_TLS_CERT_FILE` | not set | Certificate for the MQTT listener. Set together with the key file. |
| `GLOBALSTACK_IOTHUB_TLS_KEY_FILE` | not set | Private key for the MQTT listener. |

Without both, the emulator generates a self-signed certificate for `*.azure-devices.net` with `openssl` in a new directory under the system temp directory and logs its path. The directory is not removed on exit.

## Client and Compose variables

These are read by the CLI, the demo, the Compose files and the runner scripts, not by the emulator process.

| Variable | Default | Effect |
|---|---|---|
| `GLOBALSTACK_ENDPOINT` | `http://127.0.0.1:4770` | Management API URL used by `globalstack status`, `globalstack state`, `globalstack env` and `npm run demo`. The demo accepts loopback URLs only. |
| `GLOBALSTACK_ARM_HOST_PORT` | `4770` | Compose only. Host port that maps to the management API in the container. |
| `GLOBALSTACK_AZURE_IMAGE` | `ghcr.io/haawklabs/globalstack/azure-emulator:local` | Compose and runners. Emulator image. |
| `GLOBALSTACK_RUNNER_IMAGE` | per platform | Compose and runners. Runner image. |
| `GLOBALSTACK_IMAGE_BUILD_STRATEGY` | `auto` | Runner command. `auto`, `build` or `reuse`. |
| `LOCAL_TASK_PATH` | the rendered sample | Runners. Your project directory. See [IaC tools](iac/README.md). |

The Compose files also pass `ARM_SUBSCRIPTION_ID`, `ARM_TENANT_ID`, `ARM_CLIENT_ID` and `ARM_CLIENT_SECRET` from your shell into the emulator's identity variables, and `DEBUG` as is. Setting `DEBUG` to any value makes the storage listeners log details of failed Shared Key signature checks.

## Maintainer and test variables

You do not need these to use GlobalStack. They are listed so that you can recognise them.

- **Real Azure capture and comparison**: `GLOBALSTACK_REAL_AZURE_CAPTURE`, `GLOBALSTACK_REAL_AZURE_CONFORMANCE`, `GLOBALSTACK_REAL_AZURE_ACCESS_TOKEN`, `GLOBALSTACK_AKS_CAPTURE_*`, and the `GLOBALSTACK_AZURE_*` variables that end in `_ATTEMPTS`, `_DELAY_MS`, `_TIMEOUT_MS`, `_PAUSE_MS`, `_RETRIES`, `_SALT`, `_LOCATION` or `_RESOURCE_GROUP`. These make scripts call real Azure. Do not set them unless you are contributing captures.
- **Test aids that add emulator output to Azure answers**: `GLOBALSTACK_ARM_DIAGNOSTICS=include` (emulator fields in management bodies; the header `x-globalstack-diagnostics: include` does the same per request) and `GLOBALSTACK_FUNCTIONS_ECHO=on` (an HTTP function with no worker echoes the request instead of answering 501).
- **Test selection**: `GLOBALSTACK_TEST_DOCKER`, `GLOBALSTACK_SERVICEBUS_BACKEND`, `GLOBALSTACK_SERVICEBUS_EVIDENCE_DIR`, `GLOBALSTACK_DEPLOY_BACKEND`.
- **Maintainer deploy scripts**: `GLOBALSTACK_NATIVE_CLI_PORT`, `GLOBALSTACK_NATIVE_HCL_PORT`.
- **Generated Compose file for Microsoft's own emulators** (`npm run hybrid:render`): `GLOBALSTACK_MSSQL_PASSWORD`, `GLOBALSTACK_SERVICEBUS_*`, `GLOBALSTACK_POSTGRES_USER`, `GLOBALSTACK_POSTGRES_PASSWORD`, `GLOBALSTACK_POSTGRES_DB`, `GLOBALSTACK_MYSQL_USER`, `GLOBALSTACK_MYSQL_PASSWORD`, `GLOBALSTACK_MYSQL_DATABASE`.
- **Set by the runner inside its container** for your stage commands and for its own proxies: `GLOBALSTACK_TASK_DIR`, `GLOBALSTACK_WORK_DIR`, `GLOBALSTACK_REPORT_DIR`, `GLOBALSTACK_PLATFORM_ID`, `GLOBALSTACK_TEST_STAGE`, `GLOBALSTACK_RESOURCE_GROUP_NAME`, `GLOBALSTACK_STORAGE_ACCOUNT_NAME`, `GLOBALSTACK_LOCATION`, `GLOBALSTACK_TARGET_PROVIDER`, `GLOBALSTACK_AZURE_HOST`, `GLOBALSTACK_AZURE_ENDPOINT`, `GLOBALSTACK_WAIT_TIMEOUT`, and the `GLOBALSTACK_NATIVE_*` and `GLOBALSTACK_TRANSPARENT_*` proxy variables.
- **Set by the emulator inside containers it starts**: `GLOBALSTACK_IMDS_ENDPOINT`, `GLOBALSTACK_IDENTITY_ISSUER`.

## Local client compatibility

Redis and managed clusters return 201 with the resource and polling headers on creation. Managed cluster deletion returns 202 with no body. Disks and diagnostic settings return 200 on creation. PostgreSQL flexible servers and their databases return 202 with polling headers on creation and 202 with no body on deletion.

## Captured create responses

The default response to a direct management PUT that creates a resource follows the rules in `packages/azure-control-plane/src/create-contract.mjs`. They apply to the listed API versions. For example, creation of an Event Grid topic can return `Creating`. Follow the local operation URL before using it. For App Service plans the synchronous rule covers the Y1 SKU without plan settings. Other versions, updates and deployment expansion use their existing handling. Injected provisioning faults take precedence. Set `GLOBALSTACK_AZURE_CREATE_RESPONSES=legacy` to disable these initial response rules. The resource store also accepts a new Standard NAT gateway with null properties as an unassociated resource. This grants no SQL egress.

Run `npm run --silent verify:captures > verification.json` without cloud credentials or local overrides. Each row identifies the raw fixture by SHA-256. The command fails on any disagreement with the selected fields, a stale manifest or a nonempty message exception list. It checks the original manifest against the raw records and replays every other record as well.

Each case uses a fresh ARM handler. Requests, polling and final reads run in memory without opening a listening port. These comparisons cover handler behavior and exclude network transport. `fixtures/local-expectations/azure-replay-contexts.json` specifies reconstructed parent, subscription and registration conditions. These were inferred from the records. An unavailable subscription, a transitioning namespace and an unregistered provider do not establish the validity of a resource definition.

For errors, compare status, code and text with identifiers masked, or problem details without trace extensions. A missing error body permits only a status check. For successful writes compare status, body form, identity, region, selected provisioning fields and presence of recorded location and polling headers where applicable. Polling and final reads test local consistency. Lists and deletes compare bodies, except that roles use ID inclusion and assignments use selected properties after seeding a synthetic assignment.

Except for the two group-level Authorization operations recorded on 17 December with version `1900-01-01`, the current version diagnostics in `packages/azure-control-plane/src/data/azure-version-diagnostics.json` come from separate requests to Azure on 16 December 2026 using API version `1901-01-01`. They affect wording only. For historical version errors the verifier also loads partial provider data extracted from the supported lists in those errors. Run `node scripts/render/render-provider-snapshots.mjs --check` to check that extraction. `currentCatalogMatches` measures agreement without the historical overlay. The historical check tests reconstruction, not independent prediction of those lists.

The in-process `createArmServer` options include `subscriptionAvailable`, `unregisteredProviders`, `redisCreationRetired`, `providerCatalog` and `postgresRegions`. For instance, `postgresRegions: { eastus: { versions: [] } }` represents a subscription offering no PostgreSQL versions there. Setting `requiresStorageSize: true` on a region models a deferred failure for a new server with no disk size. Leave these options unset for the standard service configuration.

Run `npm run --silent verify:rechecks > rechecks.json` for a separate set of December 2026 comparisons against a working subscription in an initially empty group. The 254 inputs correspond to historical setup failures. The two additional regional trials reuse two of these IDs. The fixtures store masked results and a profile for each region. The harness reconstructs requests with the original catalogue's partition keys and deliberately invalid password inputs. It compares status and normalised errors or list counts, and the recorded asynchronous failure for one PostgreSQL write. The repeated trials are not added to the distinct count. The same command checks 15 unsupported-version PUTs against separate December responses using the standard catalogue. The extra requests use the historical version with an empty group, so a missing parent can change the rejection. Both verification commands run offline.

On 17 December 2026 we repeated 30 more cases in dedicated groups. These included 20 authorization requests with group-scoped permissions, three workflows after provider registration and seven other provider checks. The harness reconstructs a group name of the same length for JSON error positions, substitutes a unique API Management name and uses West US 2 for the invalid PostgreSQL version. Role checks compare the subscription-level response ID, scope and selected role properties. Custom group roles support metadata for one group with explicit read actions or no permissions. Assignment of those custom roles and end-to-end enforcement are outside this check.

After generating both reports run `node scripts/conformance/report-azure-coverage.mjs verification.json rechecks.json > coverage.json`. Each original ID contributes once. The report selects 633 original comparisons with current metadata, 15 fresh version checks, 252 group trials, two West US 2 trials with regional settings and the 30 follow-up cases. This replaces the two restricted East US trials. The source and the checked fields matter when interpreting any match. A missing parent can prevent validation of the child, and a matching initial response alone cannot establish successful provisioning.

### Azure OpenAI account validation

When embedding the ARM server, pass a subscription and region pair to
rehearse an account eligibility denial. Use synthetic subscription IDs.

```js
const server = createArmServer({
  store,
  openAiRestrictions: [{ subscriptionId: store.subscriptionId, location: 'eastus' }],
});
```

For OpenAI accounts using API version 2024-10-01, Provider and ProviderNoRbac
validation check the SKU and network settings first. An explicit `S0` request
in a restricted pair then returns `SpecialFeatureOrQuotaIdRequired`. The server
copies the list at startup. The default list is empty. This setting affects
preflight only. It does not enforce access on writes, check model quotas,
or contact Azure.
