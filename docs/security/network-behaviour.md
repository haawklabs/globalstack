# Network behaviour

This page lists every way GlobalStack can open a network connection, so that a security reviewer can check this statement:

> GlobalStack needs no account, licence check or telemetry and makes no outbound connection of its own. Every path that can reach the network is opt-in and listed here.

The lists were made by reading the code that ships in the npm package and the container image (`bin/`, `apps/emulator/`, `packages/core/`, `packages/azure-control-plane/` and `packages/azure-data-plane/`) for every use of `fetch`, the Node.js `http`, `https`, `http2`, `net`, `tls`, `dgram` and `dns` modules, WebSocket connections, database and messaging clients, and child processes. Repeat the search after an upgrade; the last section gives a command.

## Summary

- `globalstack start` with no variables set and no resources deployed opens listeners on `127.0.0.1` and makes no outbound connection.
- There is no sign-in, account, licence key, licence check, telemetry, analytics, crash reporting or update check. No code path contacts a GlobalStack or vendor server.
- The emulator does not use the `dgram` or `dns` modules and never runs `npm`, `git` or `az`. Names are resolved by the system resolver when one of the calls below connects to a hostname.
- No outbound call is both on by default and able to leave the machine. Every destination outside the machine comes from a resource you deploy, a variable you set or a flag you pass.
- One connection is on by default and goes to loopback but not to a GlobalStack listener: a deployed PostgreSQL or MySQL database resource makes the emulator connect to a database server on `127.0.0.1` (see [backends](#calls-to-backends-you-configure)).
- GlobalStack does not filter destinations. A deployed resource that names an external URL makes the emulator call that URL from the host's network position, including private, link-local and metadata addresses. Whoever can reach the management API can deploy such a resource.

## Listeners

Every listener binds `127.0.0.1` unless you change it. The ports are listed in [Endpoints](../endpoints.md).

| Setting | Effect |
|---|---|
| `GLOBALSTACK_HOST` or `--host <address>` | Address every listener binds. |
| `GLOBALSTACK_ARM_HOST` | Address of the management API and of its HTTPS listener. |
| `GLOBALSTACK_IMDS_HOST` | Address of the instance metadata listener. |
| `--tls` or `GLOBALSTACK_TLS_PORT` | Adds an HTTPS listener for the management API. Off by default. |
| `--proxy` or `GLOBALSTACK_AZURE_PROXY=on` | Makes the management port an HTTPS proxy for Azure hostnames. Off by default. |
| `GLOBALSTACK_IOTHUB_MQTT_PORT=off` | Turns the IoT Hub MQTT listener off. |

The container image sets `GLOBALSTACK_HOST` and `GLOBALSTACK_ARM_HOST` to `0.0.0.0`, because a container must listen on its own interfaces to have ports published. Publish those ports on `127.0.0.1`, as the README does. The image's health check calls the management API on `127.0.0.1` inside the container.

The Cosmos DB listener opens only when `GLOBALSTACK_COSMOS_POSTGRES_URL` is set, and the Container Apps ingress listener only when Docker workloads are enabled. With Docker workloads enabled, the emulator also opens listeners on the gateway addresses of the internal Docker networks it creates, so that app containers can reach the local storage, Key Vault and other services.

Listeners accept connections; they do not connect out. Access rules for them are in [SECURITY.md](../../SECURITY.md).

## Loopback calls between GlobalStack's own parts

These connections stay on the machine and go to a GlobalStack listener.

| Trigger | Destination | Default | How to turn it off |
|---|---|---|---|
| `globalstack status`, `env`, `state` and `doctor` | The management API at `--endpoint`, `GLOBALSTACK_ENDPOINT` or `http://127.0.0.1:4770` | Runs when you run the command | Do not run the command. The destination is yours to set, so an `--endpoint` on another machine is contacted. |
| A Static Web App with a linked Function App receives an `/api/*` request | The local Functions listener | On once such a site is deployed | Do not link a backend. |
| The container image's health check | The management API on `127.0.0.1` inside the container | On in the image | `docker run --no-healthcheck` |

Other handoffs between services, for example Event Grid to a function or Front Door to its WAF policy, are function calls inside the one process and open no socket.

## Calls made because a resource or setting names a target

Each row is off until you deploy the resource or set the variable in its first column. The emulator connects to exactly the target that is named. It follows no allow list for these targets.

### Targets named by deployed resources

| Trigger | Destination | Default | How to turn it off |
|---|---|---|---|
| An event is published to an Event Grid topic that has a `WebHook` event subscription | The subscription's endpoint URL, one `POST` per publish | Off until such a subscription exists | Do not deploy webhook subscriptions, or block egress. |
| A Logic Apps workflow run reaches an `Http` action | The action's `uri` | Off until such a workflow runs | Do not deploy workflows with `Http` actions, or block egress. |
| A Data Factory pipeline run reaches a Web activity | The activity's `url`. A managed identity or basic credential from the pipeline is sent when the activity asks for it. | Off until such a pipeline runs. Triggers deployed with the factory start runs on their schedule. | Do not deploy such pipelines, or block egress. |
| A Data Factory copy activity reads from an HTTP linked service | The linked service's `url` | Off until such a pipeline runs | As above. |
| A request arrives at the API Management gateway for a deployed API | The API's `serviceUrl` (HTTP or WebSocket), a backend set by policy, or the model backend of an AI gateway policy | Off until an API is deployed and called | Do not deploy APIs with external backends, or block egress. |
| An API Management `validate-jwt` policy with an OpenID configuration URL handles a request | That URL, then the `jwks_uri` it returns | Off until such a policy handles a request | Use inline keys, or block egress. |

Linked ARM templates and linked parameter files are never fetched. A deployment that uses `templateLink` or `parametersLink` is rejected with `GlobalStackValidationNotImplemented`.

Front Door and CDN endpoints do not forward to their origins in the default process. They answer with a description of the route. Forwarding happens only for endpoints that a local AKS cluster registers, and those go to that cluster's containers.

### Targets named by settings

| Trigger | Destination | Default | How to turn it off |
|---|---|---|---|
| `GLOBALSTACK_OPENAI_PROXY_ENDPOINT` or `GLOBALSTACK_OPENAI_PROXY_ACCOUNTS` | The Azure OpenAI endpoint you name. Requests to local OpenAI accounts, with their prompts, are forwarded there. | Off | Leave both unset. `GLOBALSTACK_OPENAI_CASSETTE_MODE=replay` with a cassette directory serves recorded answers from disk. |
| The OpenAI proxy with `managed-identity` credentials, or with no key | The host's managed identity endpoint: `IDENTITY_ENDPOINT`, or `http://169.254.169.254` | Off | Give the proxy a key, or leave the proxy unset. |
| `GLOBALSTACK_LOCAL_MODELS_URL` | The model server you name, for Azure OpenAI requests and AI Search embeddings | Off | Leave it unset. |
| `GLOBALSTACK_LANGUAGE_PII_URL` | The Presidio analyzer you name | Off | Leave it unset. |
| `GLOBALSTACK_STATIC_WEB_APPS_API_ORIGIN` | The origin you name, for `/api/*` requests of sites without a linked backend | Off | Leave it unset. |
| `GLOBALSTACK_FUNCTIONS_WORKERS_FILE` | The Functions host origins in the file: forwarded requests, key lookups, Event Grid deliveries and health probes | Off | Leave it unset. |
| `--proxy` or `GLOBALSTACK_AZURE_PROXY=on` | A `CONNECT` request for an Azure hostname is answered locally. A `CONNECT` for any other host on port 443 is passed through to that host, for clients on loopback only. | Off | Leave the proxy off. Tools you point at the proxy send all their HTTPS traffic through it. |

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
| A Databricks job run | `GLOBALSTACK_DATABRICKS_SPARK_IMAGE`, default `apache/spark:3.5.3-python3` | Never | None |
| A container group (`Microsoft.ContainerInstance`) | The image the resource names | Yes, when it is not in the local store | A Docker network with a route out |
| A Linux virtual machine | Ubuntu 22.04 or 24.04, pinned by digest | Yes, when it is not in the local store | A Docker network with a route out |
| A virtual machine custom script extension with `fileUris` | Not an image: the emulator downloads each `http` or `https` URI itself and copies the file into the machine | Not applicable | Not applicable |
| An AKS cluster | `GLOBALSTACK_AKS_K3S_IMAGE`, default `rancher/k3s:v1.29.2-k3s1` | Yes, when it is not in the local store | A Docker network with a route out. The cluster pulls the images of its system pods and of your pods from their registries. |

A pull goes to the registry in the image name, through the Docker engine and with the credentials the engine holds. The emulator also connects to the containers it started, for health probes, forwarded requests and the cluster API. Those connections go to container addresses on the local Docker networks.

To avoid every registry connection, leave Docker workloads off, or load the images into the local store first and do not deploy container groups, virtual machines or AKS clusters with images that are missing.

## Code in the package that the default process does not load

The package also holds modules that `globalstack start` never imports. They run only when your own code, or a repository script, imports them. They are listed because the search below finds them.

| Module | What it would do |
|---|---|
| `isolated-service-bus-backend.mjs` | Runs Microsoft's SQL Server and Service Bus emulator images with `docker run`, which pulls them when they are missing. Needs Docker workloads enabled and `GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y`. |
| `azure-sql-gateway.mjs`, `tds-protocol.mjs` | Runs Microsoft's SQL Server image with `docker run`, which pulls it when it is missing, and connects to it on loopback. Needs the same licence variable. |
| `language-pii.mjs` (`startPresidioAnalyzer`) | Runs a Presidio analyzer image with `docker run`, which pulls it when it is missing. |
| `storage-proxy.mjs`, `azurite-client.mjs` | Forward storage requests to a storage backend named by the caller. |
| `local-postgres-principals.mjs` | Connects to a PostgreSQL backend named by the caller. |

## What GlobalStack does not control

GlobalStack is an emulator. It is not a sandbox.

- Code that runs beside it, such as your tests, IaC tools, CI steps and coding agents, uses the network with its own permissions. GlobalStack does not see or limit that traffic.
- Tools pointed at the emulator still make their own connections. The Azure CLI downloads Bicep and extensions, Terraform downloads providers, and SDKs may contact their default endpoints for anything you did not redirect.
- Container groups, virtual machines and AKS pods started by the emulator can reach the network. Scripts in a virtual machine's custom data or extensions run with that access.
- The destinations in the tables above are not filtered. Treat the ability to deploy to the emulator as the ability to make HTTP requests from its host.
- This page covers GlobalStack's own code. Its dependencies are listed in the SBOM of each release and were not audited line by line for this page.

If the statement at the top must hold in your environment whatever is deployed, enforce it outside the process: run the emulator in a network namespace or container without a route out (`docker run --network none` cannot publish ports, so use an internal network and a client on it), or apply a host firewall rule to the emulator's user. [Sandbox profile](../evaluation/sandbox-profile.md) gives the flags for such a container, and a check that counts the connection attempts the emulator made while a client used it.

Repository scripts that are not part of the package behave differently and are outside this page. Building images pulls base images, the capture and comparison scripts call real Azure when a maintainer sets their variables, and `npm ci` contacts the npm registry.

## Check it yourself

Search the shipped sources for network use:

```bash
grep -rnE "fetch(Impl|File)?\(|(httpRequest|httpsRequest|\.request|= request)\(|\bconnect\(|dgram|node:dns|new WebSocket|new (pg\.|Pg)?(Client|Pool)\(|createConnection\(|ServiceBusClient\(|new Docker\(|execFile" \
  bin apps/emulator packages/core/src packages/azure-control-plane/src packages/azure-data-plane/src \
  --include='*.mjs' | grep -v '\.test\.mjs'
```

Watch a running instance. On Linux, with no resources deployed, the emulator's process should hold listening sockets only:

```bash
globalstack start &
ss --all --tcp --udp --processes --numeric | grep "pid=$!"
```
