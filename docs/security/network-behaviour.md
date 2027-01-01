# Network behaviour

This page lists every way GlobalStack can open a network connection, so that a security reviewer can check this statement:

> GlobalStack needs no account, licence check or telemetry and makes no outbound connection of its own. An idle emulator with the default settings opens none. Resources that you deploy, variables and flags can cause connections, and every path is listed here.

The lists were made by reading the code that ships in the npm package and the container image (`bin/`, `apps/emulator/`, `packages/core/`, `packages/azure-control-plane/` and `packages/azure-data-plane/`) for every use of `fetch`, the Node.js `http`, `https`, `http2`, `net`, `tls`, `dgram` and `dns` modules, WebSocket connections, database and messaging clients, and child processes. Repeat the search after an upgrade; the last section gives a command.

## Summary

- `globalstack start` with no variables set and no resources deployed opens listeners on `127.0.0.1` and makes no outbound connection.
- There is no sign-in, account, licence key, licence check, telemetry, analytics, crash reporting or update check. No code path contacts a GlobalStack or vendor server.
- The emulator does not use the `dgram` module and never runs `npm`, `git` or `az`. Names are resolved by the system resolver when one of the calls below connects to a hostname. The outbound policy calls the same resolver through `dns.lookup` so that it can check the answer before connecting; it sends no other DNS query.
- No outbound call is both on by default and able to leave the machine. Every destination outside the machine comes from a resource you deploy, a variable you set or a flag you pass.
- One connection is on by default and goes to loopback but not to a GlobalStack listener: a deployed PostgreSQL or MySQL database resource makes the emulator connect to a database server on `127.0.0.1` (see [backends](#calls-to-backends-you-configure)).
- Calls to a destination that a deployed resource names go through the [outbound policy](#outbound-policy), set with `GLOBALSTACK_OUTBOUND`. The default permits calls from the host to public and private addresses, subject to the Azure gateway restriction below. Link-local and metadata addresses and the grader listener are protected by the address checks below. With the grader interface on, the default is `local`. Whoever can reach the management API can deploy such a resource.

## Listeners

Every listener binds `127.0.0.1` unless you change it. The ports are listed in [Endpoints](../endpoints.md).

| Setting | Effect |
|---|---|
| `GLOBALSTACK_HOST` or `--host <address>` | Address every listener binds, except the grader listener. |
| `GLOBALSTACK_GRADER_HOST` | Address of the grader listener, `127.0.0.1` by default. It does not follow `GLOBALSTACK_HOST`. |
| `GLOBALSTACK_ARM_HOST` | Address of the management API and of its HTTPS listener. |
| `GLOBALSTACK_IMDS_HOST` | Address of the instance metadata listener. |
| `--tls` or `GLOBALSTACK_TLS_PORT` | Adds an HTTPS listener for the management API. Off by default. |
| `--proxy`, `GLOBALSTACK_AZURE_PROXY=on` or `GLOBALSTACK_AZURE_PROXY=strict` | Makes the management port an HTTPS proxy for Azure hostnames. Off by default. |
| `GLOBALSTACK_IOTHUB_MQTT_PORT=off` | Turns the IoT Hub MQTT listener off. |
| `GLOBALSTACK_AMQPS_PORT=off` | Turns the AMQP over TLS listener for Service Bus and Event Hubs off. |

The container image sets `GLOBALSTACK_HOST` and `GLOBALSTACK_ARM_HOST` to `0.0.0.0`, because a container must listen on its own interfaces to have ports published. Publish those ports on `127.0.0.1`, as the README does. The image's health check calls the management API on `127.0.0.1` inside the container.

The Cosmos DB listener opens only when `GLOBALSTACK_COSMOS_POSTGRES_URL` is set, and the Container Apps ingress listener only when Docker workloads are enabled. The AMQP over TLS listener opens only when Docker workloads are enabled, `GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y` is set and the HTTPS listener is on; each running Service Bus or Event Hubs namespace then also has a listener on a free port of the same address, two for Event Hubs. Microsoft's emulators do not check keys, so anyone who can reach these listeners can send and receive. With Docker workloads enabled, the emulator also opens listeners on the gateway addresses of the internal Docker networks it creates, so that app containers can reach the local storage, Key Vault and other services.

Listeners accept connections; they do not connect out. Access rules for them are in [SECURITY.md](../../SECURITY.md).

## Linux host input policy for Docker workloads

The internal Docker networks have a host gateway. Functions and Container Apps use it for platform callbacks. Host processes also initiate connections to workloads and messaging backends. An internal Docker network alone does not restrict access to services listening on the host.

On a dedicated Linux Docker host, reserve the interface prefixes `gsw-a-` and `gsw-s-` for GlobalStack. Before starting workloads, have the host administrator review [workload-input.nft](workload-input.nft) and install it once in the Docker daemon's network namespace. Managed bridges require this policy by default. Before network creation the emulator checks the local Docker endpoint, daemon name and the ordered rules reported by `/usr/sbin/nft -s list table inet globalstack_workloads`. A remote context, unreadable policy or unfamiliar rendering stops startup of that workload. The default check never invokes sudo or changes host rules. On hosts where an administrator has delegated only the read command, `GLOBALSTACK_WORKLOAD_GATEWAY=verify-sudo` runs `sudo -n /usr/sbin/nft -s list table inet globalstack_workloads`. A refused command stops the workload.

Keep the policy installed for the lifetime of the networks. Run the check in the daemon’s network namespace. A shared hostname alone cannot establish namespace identity. Do not grant the emulator root access just to read firewall rules. For trusted applications on disposable hosts only, `GLOBALSTACK_WORKLOAD_GATEWAY=trusted` restores the previous behaviour and allows access to host services. Never use this exception to run untrusted submissions.

```sh
sudo mkdir /sys/fs/cgroup/globalstack
sudo nft --check --file docs/security/workload-input.nft
sudo nft --file docs/security/workload-input.nft
sudo nft list table inet globalstack_workloads
```

This policy requires a unified cgroup v2 hierarchy and nftables with connection tracking and socket cgroup support. Reserve the root-owned `globalstack` cgroup for the emulator and its trusted platform helpers. Configure it before loading the rules. Do not remove and recreate the group while the rules are active, because nftables matches its kernel identity.

For Functions or Container Apps with callbacks, start GlobalStack in that group. For example, run this from Bash with the read-only policy check configured above. Only the group assignment needs administrator privileges. The emulator continues as the invoking user.

```bash
(
  pid=$BASHPID
  sudo tee /sys/fs/cgroup/globalstack/cgroup.procs <<<"$pid" >/dev/null || exit 1
  GLOBALSTACK_WORKLOAD_GATEWAY=verify-sudo exec globalstack start
)
```

When upgrading from 0.1.7, stop managed workloads and remove the old table before installing these rules. The verifier rejects the previous policy. The new rules filter host input on matching interfaces. Other firewall rules can still deny a connection.

- The `gsw-s-` bridges for messaging, Durable Task Scheduler, web apps and Container Apps without a platform adapter accept replies to host connections. They drop new connections to the host.
- The `gsw-a-` bridges for Functions and Container Apps with platform callbacks allow new IPv4 TCP connections only to explicitly bound sockets created in the reserved cgroup or its descendants. Wildcard listeners and listeners outside that group are blocked. The group is a shared trust boundary. Run only trusted platform processes there and use separate hosts for mutually untrusted tenants.

Recreate old workload networks before relying on the prefix match. Reserve the prefixes across reboots and load the policy before workloads restart. If the policy cannot be loaded, keep Docker workloads disabled on hosts that depend on this protection. To remove the policy after stopping workloads, run `sudo nft delete table inet globalstack_workloads`, then remove the empty group with `sudo rmdir /sys/fs/cgroup/globalstack`. Other Docker networks, including compute VMs and container groups, are outside this policy. Use the separate training sandbox for untrusted submissions.


### Run the document scenario

With the policy installed as above, run this from the repository root. It uses the delegated read command. The [scenario guide](../../experiments/production-scenarios/README.md#host-prerequisites-for-document-processing) lists the other prerequisites.

```bash
(
  pid=$BASHPID
  sudo tee /sys/fs/cgroup/globalstack/cgroup.procs <<<"$pid" >/dev/null || exit 1
  GLOBALSTACK_WORKLOAD_GATEWAY=verify-sudo exec npm run e2e:scenarios -- --only=document-faults
)
```

A refusal names one of these codes:

- `WORKLOAD_CGROUP_REQUIRED`: the command does not run in the `globalstack` cgroup.
- `WORKLOAD_CGROUP_UNREADABLE`: `/proc/self/cgroup` could not be read.
- `WORKLOAD_POLICY_MISSING`: the table is not loaded. Install `workload-input.nft` as above.
- `WORKLOAD_POLICY_UNREADABLE`: reading the table failed. `nft` may be missing or read access refused. An administrator can check with `sudo nft list table inet globalstack_workloads`.
- `WORKLOAD_POLICY_MISMATCH`: the table differs from `workload-input.nft`.
- `WORKLOAD_HOST_INVALID`: the host is not a local Linux Docker host, or a Docker or gateway variable forbids the check.

### Verify the workload input policy

On Linux with Python 3, util-linux, iproute2 and nftables, review the test and run `sudo python3 -I scripts/evaluation/workload-input.py` from a trusted checkout. The test creates disconnected network namespaces and loads the policy only inside the temporary host namespace. It checks that a wildcard listener accepts traffic before the policy loads and rejects it on both managed interface classes afterwards. It also checks an explicitly bound listener outside the callback group, a callback inside it and replies to host connections. Run the test outside the reserved group. It creates and removes that group if absent.

The wildcard listener is bound to the test’s virtual Ethernet interface before it starts listening. Each case also checks that loopback cannot reach it. The test uses virtual Ethernet pairs. It does not verify installation on the Docker host, authenticate the callback process or test every path taken by an application.

## Loopback calls between GlobalStack's own parts

These connections stay on the machine and go to a GlobalStack listener.

| Trigger | Destination | Default | How to turn it off |
|---|---|---|---|
| `globalstack status`, `env`, `state` and `doctor` | The management API at `--endpoint`, `GLOBALSTACK_ENDPOINT` or `http://127.0.0.1:4770` | Runs when you run the command | Do not run the command. The destination is yours to set, so an `--endpoint` on another machine is contacted. |
| `globalstack mcp` | The management API at the same address, on this machine only. See [what it cannot reach](../mcp.md#what-it-cannot-reach). | Runs when a client starts it | Do not add it to a client. |
| A Static Web App with a linked Function App receives an `/api/*` request | The local Functions listener | On once such a site is deployed | Do not link a backend. |
| The container image's health check | The management API on `127.0.0.1` inside the container | On in the image | `docker run --no-healthcheck` |

Other handoffs between services, for example Event Grid to a function or Front Door to its WAF policy, are function calls inside the one process and open no socket.

## Calls made because a resource or setting names a target

Each row is off until you deploy the resource or set the variable in its first column. Targets named by deployed resources are checked against the [outbound policy](#outbound-policy) first. Targets named by settings are not: the emulator connects to exactly the target that is named.

### Targets named by deployed resources

| Trigger | Destination | Default | How to turn it off |
|---|---|---|---|
| An event is published to an Event Grid topic that has a `WebHook` event subscription | The subscription's endpoint URL, one `POST` per publish | Off until such a subscription exists | Do not deploy webhook subscriptions, or block egress. |
| A Logic Apps workflow run reaches an `Http` action | The action's `uri` | Off until such a workflow runs | Do not deploy workflows with `Http` actions, or block egress. |
| A Data Factory pipeline run reaches a Web activity | The activity's `url`. A managed identity or basic credential from the pipeline is sent when the activity asks for it. | Off until such a pipeline runs. Triggers deployed with the factory start runs on their schedule. | Do not deploy such pipelines, or block egress. |
| A Data Factory copy activity reads from an HTTP linked service | The linked service's `url` | Off until such a pipeline runs | As above. |
| A request arrives at the API Management gateway for a deployed API | The API's `serviceUrl` (HTTP or WebSocket), a backend set by policy, or the model backend of an AI gateway policy | Off until an API is deployed and called | Do not deploy APIs with external backends, or block egress. |
| An API Management `validate-jwt` policy with an OpenID configuration URL handles a request | That URL, then the `jwks_uri` it returns | Off until such a policy handles a request | Use inline keys, or block egress. |
| A virtual machine custom script extension with `fileUris` runs (Docker workloads only) | Each `http` or `https` URI | Off until such an extension is deployed | Do not deploy such extensions, or block egress. |

Every row of this table goes through the outbound policy, so `GLOBALSTACK_OUTBOUND=deny` turns all of them off and `local` keeps them on the machine.

Linked ARM templates and linked parameter files are never fetched. A template that uses `templateLink` or `parametersLink` is refused with `501`, also when a nested deployment has the link.

Front Door and CDN endpoints do not forward to their origins in the default process. They answer with a description of the route. Forwarding happens only for endpoints that a local AKS cluster registers, and those go to that cluster's containers. Code that embeds the edge router with an origin resolver of its own gets the outbound policy for every origin the resolver does not map.

### Outbound policy

With no explicit outbound setting, API Management and Front Door refuse unresolved destinations under the emulator’s Azure domain list, including Azure Container Apps and AKS subdomains, before DNS lookup. An explicit `GLOBALSTACK_OUTBOUND=allow:...` can permit a specific upstream. Explicit `open` permits public forwarding. Custom domains require their own egress controls. Use `deny` for isolated runs.

`GLOBALSTACK_OUTBOUND` decides which destinations the calls in the table above may reach. The value is checked at start, and a value that is not valid stops the start with a message.

| Value | Destinations allowed |
|---|---|
| `open` | Any, except the always-refused set below. When unset, gateway calls also have the Azure domain restriction above. |
| `local` | Loopback addresses (`127.0.0.0/8`, `::1`), and this instance's own listener ports on the machine's other addresses. The default when `GLOBALSTACK_GRADER_PORT` is set; the start banner says so. |
| `deny` | No outbound destinations. Internal routing between emulator listeners remains available. |
| `allow:<list>` | Only what the comma-separated list names. An entry is a host name (`api.example.com`), a suffix pattern (`*.internal.example`, which does not match `internal.example` itself), an IP address or a CIDR range (`10.0.0.0/8`, `fd12::/16`). An entry can end in `:port` to allow that port only; write an IPv6 address with a port as `[fd00::1]:8443`. Loopback is not implied: list `127.0.0.0/8` if you want it. |

**Refused unless specifically allowed by address**

- link-local and metadata addresses: `169.254.0.0/16` (which holds `169.254.169.254`), `fe80::/10` and `fd00:ec2::254`;
- the grader listener's port on any address of the machine, while the grader interface is on.

Only an explicit address entry in an allow list lifts these restrictions. Use an IP address or CIDR range that covers the metadata address, or an address entry that ends in the grader port, such as `127.0.0.1:10020`. A host name entry never does, because whoever answers DNS for that name would choose the address.

How a destination is checked:

- The host is read the way the HTTP client reads it, so `2130706433`, `0x7f.0.0.1`, `0177.0.0.1` and `127.0.0.1.` are all `127.0.0.1`, and a trailing dot on a name is dropped. An IPv4-mapped IPv6 address such as `::ffff:169.254.169.254` is treated as the IPv4 address. A NAT64 address is also checked against the always-refused set by the IPv4 address it carries.
- A host name is resolved once by the system resolver. Every address in the answer is checked, and one refused address refuses the call. The connection is then opened to the addresses that were checked, not to the name, so a second DNS answer cannot differ from the checked one.
- In `local` mode only `localhost` and names under `.localhost` are resolved. In `allow` mode only those and names that match a name entry are resolved. Other names are refused without a DNS query. In `open` mode every name is resolved, as before.
- Calls made with `fetch` follow redirects, and every hop is checked the same way. API Management returns a backend's redirect to the client and does not follow it.

A refused call fails the way an unreachable target does for that feature: an Event Grid delivery is dropped as a failed attempt, a Logic Apps `Http` action and a Data Factory Web or copy activity fail, an API Management gateway request answers `502`, and a `validate-jwt` policy rejects the token. Each refusal writes one line to standard error with the feature, the resource and the destination's host and port, never its path, query string or headers:

```text
[globalstack] outbound: refused eventGrid call of topics/orders/eventSubscriptions/hook to 169.254.169.254:80 (link-local or metadata address)
```

With the grader interface on, `GET /grader/v1/summary` reports the mode and the number of refusals per feature under `outbound`.

**Outside the policy.** The policy covers destinations that deployed resources name. It does not cover:

- every destination in [Targets named by settings](#targets-named-by-settings) and [Calls to backends you configure](#calls-to-backends-you-configure): the OpenAI proxy endpoint and its managed identity endpoint, the local model server, the PII analyzer, the Static Web Apps API origin, the Functions workers file, and the Cosmos DB, PostgreSQL and MySQL backends. The operator names these, and no property of a deployed resource changes their host;
- the [loopback calls between GlobalStack's own parts](#loopback-calls-between-globalstacks-own-parts), and connections to containers the emulator started;
- everything in [Docker engine use](#docker-engine-use) other than the custom script download: image pulls go through the Docker engine, and containers use the network on their own;
- DNS queries in `open` mode and for names an allow list matches: the query itself leaves the machine before the answer is checked.

### Targets named by settings

| Trigger | Destination | Default | How to turn it off |
|---|---|---|---|
| `GLOBALSTACK_OPENAI_PROXY_ENDPOINT` or `GLOBALSTACK_OPENAI_PROXY_ACCOUNTS` | The Azure OpenAI endpoint you name. Requests to local OpenAI accounts, with their prompts, are forwarded there. | Off | Leave both unset. `GLOBALSTACK_OPENAI_CASSETTE_MODE=replay` with a cassette directory serves recorded answers from disk. |
| The OpenAI proxy with `managed-identity` credentials, or with no key | The host's managed identity endpoint: `IDENTITY_ENDPOINT`, or `http://169.254.169.254` | Off | Give the proxy a key, or leave the proxy unset. |
| `GLOBALSTACK_LOCAL_MODELS_URL` | The model server you name, for Azure OpenAI requests and AI Search embeddings | Off | Leave it unset. |
| `GLOBALSTACK_LANGUAGE_PII_URL` | The Presidio analyzer you name | Off | Leave it unset. |
| `GLOBALSTACK_STATIC_WEB_APPS_API_ORIGIN` | The origin you name, for `/api/*` requests of sites without a linked backend | Off | Leave it unset. |
| `GLOBALSTACK_FUNCTIONS_WORKERS_FILE` | The Functions host origins in the file: forwarded requests, key lookups, Event Grid deliveries and health probes | Off | Leave it unset. |
| `--proxy` or `GLOBALSTACK_AZURE_PROXY=on` | A `CONNECT` request for an Azure hostname is answered locally. A `CONNECT` for any other host on port 443 is passed through to that host, for clients on loopback only and within the outbound policy. With `GLOBALSTACK_AZURE_PROXY=strict` it is refused for every client and nothing is connected or resolved. | Off | Leave the proxy off, or use `strict`. Tools you point at the proxy send all their HTTPS traffic through it. |

### Calls to backends you configure

| Trigger | Destination | Default | How to turn it off |
|---|---|---|---|
| A PostgreSQL or MySQL flexible server database is deployed or deleted, a PostgreSQL extension allow list is set, or a database migration runs | The server in `GLOBALSTACK_POSTGRES_ENDPOINT` (default `127.0.0.1:5432`) or `GLOBALSTACK_MYSQL_ENDPOINT` (default `127.0.0.1:3306`) | On once such a resource is deployed. The default target is loopback and is not part of GlobalStack; with nothing listening there the connection is refused and the resource stays a record. | Do not deploy these resource types. The variables move the target, so a remote value makes the emulator connect to that host. |
| `GLOBALSTACK_COSMOS_POSTGRES_URL` | The PostgreSQL server you name. The connection opens at start. | Off | Leave it unset. |

## Docker engine use

All of this is off unless `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` is set. The one exception is `globalstack doctor`, which runs `docker version` and `docker images` to report on the local setup. Both ask the local Docker engine only.

With the variable set, the emulator runs the `docker` command and, for AKS, talks to the Docker socket (`GLOBALSTACK_DOCKER_SOCKET`). Whether an image comes from a registry depends on the feature:

| Trigger | Image | Pulled from a registry | Network of the container |
|---|---|---|---|
| A Function App, web app or Container App that names a container image | The image the resource names | Never. It must be in the local image store. | An internal Docker network with no route out |
| A Function App that uses the Durable Task Scheduler | Microsoft's scheduler emulator image, pinned by digest | Never | Internal |
| A Service Bus or Event Hubs namespace, when `GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y` is also set | Microsoft's Service Bus emulator and SQL Server images, or its Event Hubs emulator and Azurite images, pinned by digest | Never. They must be in the local image store. | An internal Docker network with no route out, one per namespace. No port is published. |
| A Databricks job run | `GLOBALSTACK_DATABRICKS_SPARK_IMAGE`, default `apache/spark:3.5.3-python3` | Never | None |
| A container group (`Microsoft.ContainerInstance`) | The image the resource names | Yes, when it is not in the local store | A Docker network with a route out |
| A Linux virtual machine | Ubuntu 22.04 or 24.04, pinned by digest | Yes, when it is not in the local store | A Docker network with a route out |
| A virtual machine custom script extension with `fileUris` | Not an image: the emulator downloads each `http` or `https` URI itself, subject to the [outbound policy](#outbound-policy), and copies the file into the machine | Not applicable | Not applicable |
| An AKS cluster | `GLOBALSTACK_AKS_K3S_IMAGE`, default `rancher/k3s:v1.29.2-k3s1` | Yes, when it is not in the local store | A Docker network with a route out. The cluster pulls the images of its system pods and of your pods from their registries. |

A pull goes to the registry in the image name, through the Docker engine and with the credentials the engine holds. The emulator also connects to the containers it started, for health probes, forwarded requests and the cluster API. Those connections go to container addresses on the local Docker networks.

To avoid every registry connection, leave Docker workloads off, or load the images into the local store first and do not deploy container groups, virtual machines or AKS clusters with images that are missing.

## Code in the package that the default process does not load

The package also holds modules that `globalstack start` never imports. They run only when your own code, or a repository script, imports them. They are listed because the search below finds them.

| Module | What it would do |
|---|---|
| `azure-sql-gateway.mjs`, `tds-protocol.mjs` | Runs Microsoft's SQL Server image with `docker run`, which pulls it when it is missing, and connects to it on loopback. Needs `GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y`. |
| `language-pii.mjs` (`startPresidioAnalyzer`) | Runs a Presidio analyzer image with `docker run`, which pulls it when it is missing. |
| `storage-proxy.mjs`, `azurite-client.mjs` | Forward storage requests to a storage backend named by the caller. |
| `local-postgres-principals.mjs` | Connects to a PostgreSQL backend named by the caller. |

## What GlobalStack does not control

GlobalStack is an emulator. It is not a sandbox.

- Code that runs beside it, such as your tests, IaC tools, CI steps and coding agents, uses the network with its own permissions. GlobalStack does not see or limit that traffic.
- Tools pointed at the emulator still make their own connections. The Azure CLI downloads Bicep and extensions, Terraform downloads providers, and SDKs may contact their default endpoints for anything you did not redirect.
- Container groups, virtual machines and AKS pods started by the emulator can reach the network. Scripts in a virtual machine's custom data or extensions run with that access.
- With `GLOBALSTACK_OUTBOUND` unset, the Azure gateway restriction applies in addition to the address checks. Explicit `open` removes the gateway restriction. Treat the ability to deploy to the emulator as the ability to make HTTP requests from its host, unless you set `local`, `deny` or an allow list. The policy is a check inside the process and does not replace a network boundary.
- This page covers GlobalStack's own code. Its dependencies are listed in the SBOM of each release and were not audited line by line for this page.

If the statement at the top must hold in your environment whatever is deployed, enforce it outside the process: run the emulator in a network namespace or container without a route out (`docker run --network none` cannot publish ports, so use an internal network and a client on it), or apply a host firewall rule to the emulator's user. [Sandbox profile](../evaluation/sandbox-profile.md) gives the flags for such a container, and a check that counts the connection attempts the emulator made while a client used it.

Repository scripts that are not part of the package behave differently and are outside this page. Building images pulls base images, the capture and comparison scripts call real Azure when a maintainer sets their variables, and `npm ci` contacts the npm registry.

## Check it yourself

Search the shipped sources for network use:

```bash
grep -rnE "(f|outboundF)etch(Impl|File)?\(|(httpRequest|httpsRequest|outboundRequest|\.request|= request)\(|\bconnect\(|dgram|node:dns|new WebSocket|new (pg\.|Pg)?(Client|Pool)\(|createConnection\(|ServiceBusClient\(|new Docker\(|execFile" \
  bin apps/emulator packages/core/src packages/azure-control-plane/src packages/azure-data-plane/src \
  --include='*.mjs' | grep -v '\.test\.mjs'
```

Watch a running instance. On Linux, with no resources deployed, the emulator's process should hold listening sockets only:

```bash
globalstack start &
ss --all --tcp --udp --processes --numeric | grep "pid=$!"
```
