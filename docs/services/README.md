# Services

This page lists the Azure services GlobalStack emulates and how deep the emulation goes. It is drawn from the capability registry in `packages/core/src/azure-tier1-capabilities.mjs` and from the listeners the emulator opens. The generated [service scope](../SERVICE-SCOPE.md) has the exact resource types and the known gaps of every entry.

## How to read the table

**Management API** means you can create, read, update and delete the service's resources through ARM requests on port 4770, directly or from a template. Every service with a resource provider in the tables has this for a bounded set of operations.

The emulator stores API version sets, Dapr components, cluster maintenance configurations and workspace saved searches. Secret values for Dapr components, container apps and jobs are included in saved state and returned by `POST listSecrets`. It does not route by version, start components, perform maintenance or run saved queries.

**Local data plane** says whether an application can also use the resource:

- **Yes, port N**: `npx globalstack start` opens a listener for it. Requests are routed by `Host` header, see [Endpoints](../endpoints.md).
- **Needs a backend**: the data plane works when you supply the named backend.
- **Needs Docker workloads**: the resource runs as a container when `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` is set, and is a record only without it.
- **No listener**: the default process opens no port for the service. Its resources can be deployed and read back, and other resources can reference them. Any behavior beyond that happens inside the emulator and is described in [service scope](../SERVICE-SCOPE.md).
- **Not yet verified**: the code has a local runtime for the service, but this documentation pass did not confirm how to reach it from the default process.

A "Yes" does not mean the whole Azure API of that service. Each data plane covers a bounded set of operations. The rest get an error, `501` on some services and `404` or `405` on others.

## Cloud validation

No service is marked cloud-validated. In the registry, `cloudValidated` is `false` for every capability.

Cloud-validated would mean that the relevant behavior of the service has been captured from real Azure and the emulator is tested against those captures, as defined in the [conformance model](../CONFORMANCE-MODEL.md). Today, parts of each service are checked against captured Azure responses and the rest is implemented from public API documentation. Treat a passing local run as a fast first check, not as proof that the same deployment succeeds in Azure.

## Storage

| Service | Resource provider | Local data plane |
|---|---|---|
| Storage accounts and Blob storage | `Microsoft.Storage` | Yes, port 10000. Shared Key, [public containers and SAS](../endpoints.md#public-containers-and-shared-access-signatures). |
| Queue storage | `Microsoft.Storage` | Yes, port 10001 |
| Table storage | `Microsoft.Storage` | Yes, port 10002 |
| Azure Files | `Microsoft.Storage`, `Microsoft.NetApp` | [FileREST for deployed shares](#azure-files) |

Limits of block uploads to Blob storage. Blob contents are held in memory, so these are emulator limits and are lower than Azure's:

- A block (Put Block) is at most 32 MiB. A larger one is refused with `413 RequestBodyTooLarge`. Azure allows 4000 MiB.
- A blob uploaded with Put Blob is at most 256 MiB, and the committed blobs of all accounts together, with retained versions, total at most 1 GiB. Past either limit the upload or commit answers `413 RequestBodyTooLarge`.
- A blob committed with Put Block List is at most 256 MiB (`413 RequestBodyTooLarge`), and a block list names at most 50,000 blocks (`400 BlockListTooLong`) in a document of at most 8 MiB.
- A blob has at most 100,000 uncommitted blocks (`409 BlockCountExceedsLimit`), as on Azure. The uncommitted blocks of one account total at most 256 MiB, with every block counted as at least 1 KiB; past that, Put Block answers `413 RequestBodyTooLarge` until blocks are committed or discarded.
- Uncommitted blocks are discarded by Put Blob, Delete Blob, a committed block list and the deletion of the container, and a week after the last block was staged for the blob.
- A Set Blob Service Properties document is at most 64 KiB.

Blob Storage stores block blobs only. Page blobs, append blobs and copies from a URL (Copy Blob, Put Blob From URL, Put Block From URL) are refused with `501` and store nothing.

## Compute and containers

| Service | Resource provider | Local data plane |
|---|---|---|
| Azure Functions | `Microsoft.Web` | Yes, port 7071. Built-in HTTP routing for deployed apps, or your own Functions host through `GLOBALSTACK_FUNCTIONS_WORKERS_FILE`. A container Function App runs with Docker workloads, see [app workloads](#app-workloads). |
| App Service web apps | `Microsoft.Web` | Yes, port 7071 (shared with Functions). A container web app runs with Docker workloads, see [app workloads](#app-workloads). |
| Static Web Apps | `Microsoft.Web` | Yes, port 10014. Upload built output as a zip; GlobalStack does not build the app. |
| Container Apps | `Microsoft.App` | Port 10018, only with Docker workloads, see [app workloads](#app-workloads). Without them apps are records only. Environment storage, AzureFile volumes and volume mounts are saved. Local containers do not mount the files. |
| Azure Kubernetes Service | `Microsoft.ContainerService` | Port 10005. Real clusters need Docker workloads. |
| Virtual machines, scale sets, managed disks | `Microsoft.Compute` | Needs Docker workloads. Linux VMs from Canonical Ubuntu 22.04 or 24.04 images only. Instance metadata on port 10016. |
| Container Registry | `Microsoft.ContainerRegistry` | Yes, port 4770 (Management API). See [Push and pull with Docker](#push-and-pull-with-docker). |
| Container Instances | `Microsoft.ContainerInstance` | Needs Docker workloads. One Linux container per group; state and logs are read through the management API. No port is published on the host. |

### Push and pull with Docker

These commands need `curl`, `jq`, a Linux host with Docker Engine, and an emulator on its default port 4770 with role checks off. Docker and the emulator must share the host's loopback address. Docker Desktop on macOS and Windows runs Docker in a virtual machine with a loopback address of its own, so this does not work there as written.

Create a registry with the admin user enabled:

```bash
group=http://127.0.0.1:4770/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/registry-demo
registry=$group/providers/Microsoft.ContainerRegistry/registries/demoregistry
arm() { curl -fsS -H 'Authorization: Bearer globalstack-local-token' -H 'Content-Type: application/json' "$@"; }
arm -X PUT "$group?api-version=2023-07-01" -d '{"location":"eastus"}'
arm -X PUT "$registry?api-version=2023-07-01" -d '{"location":"eastus","sku":{"name":"Basic"},"properties":{"adminUserEnabled":true}}'
```

Sign in with its admin credentials, then push and pull an image you have, here `my-app:latest`. The registry name is the first part of the image path:

```bash
arm -X POST "$registry/listCredentials?api-version=2023-07-01" -d '{}' | jq -r '.passwords[0].value' |
  docker login 127.0.0.1:4770 --username demoregistry --password-stdin
docker tag my-app:latest 127.0.0.1:4770/demoregistry/my-app:v1
docker push 127.0.0.1:4770/demoregistry/my-app:v1
docker pull 127.0.0.1:4770/demoregistry/my-app:v1
```

Clean up:

```bash
docker logout 127.0.0.1:4770
docker image rm 127.0.0.1:4770/demoregistry/my-app:v1
arm -X DELETE "$group?api-version=2023-07-01"
```

All registries of an emulator share a budget of 64 MiB and 4,096 entries, so use small images. The registry serves only what was pushed to it and never pulls from elsewhere. Only the admin credentials work, tokens do not. See the [registry parity pack](../coverage/container-registry-parity-pack.md#default-emulator-image-transfers) for the other limits.

## Databases

| Service | Resource provider | Local data plane |
|---|---|---|
| Cosmos DB for NoSQL | `Microsoft.DocumentDB` | Needs a backend: PostgreSQL through `GLOBALSTACK_COSMOS_POSTGRES_URL`, then port 8081 |
| Azure Database for PostgreSQL flexible server | `Microsoft.DBforPostgreSQL` | Needs a backend: a PostgreSQL server at `GLOBALSTACK_POSTGRES_ENDPOINT`. The Compose file includes one. |
| Azure Database for MySQL flexible server | `Microsoft.DBforMySQL` | Needs a backend: a MySQL server at `GLOBALSTACK_MYSQL_ENDPOINT`. The Compose file includes one. |
| Azure SQL Database | `Microsoft.Sql` | Needs Docker workloads, the accepted SQL Server image terms and `GLOBALSTACK_SQL_PORT`. See [Connect to Azure SQL](../configuration.md#connect-to-azure-sql). |
| Azure Cache for Redis | `Microsoft.Cache/redis` | Optional local Redis over TLS. See [Connect to Azure Cache for Redis](../configuration.md#connect-to-azure-cache-for-redis). |
| Synapse dedicated SQL pool | `Microsoft.Synapse` | Uses SQL Server on the shared SQL listener. See [Connect to a Synapse dedicated SQL pool](../configuration.md#connect-to-a-synapse-dedicated-sql-pool) for setup and limits. |
| Database Migration Service | `Microsoft.DataMigration` | No listener of its own. Runs against the PostgreSQL and MySQL backends. |

## Messaging and events

| Service | Resource provider | Local data plane |
|---|---|---|
| Event Grid | `Microsoft.EventGrid` | Yes, port 6010 |
| Service Bus queues and topics | `Microsoft.ServiceBus` | Opt-in: AMQP served by Microsoft's Service Bus emulator, one per namespace. See [Service Bus and Event Hubs messaging](#service-bus-and-event-hubs-messaging). |
| Event Hubs | `Microsoft.EventHub` | Opt-in: AMQP and Kafka served by Microsoft's Event Hubs emulator, one per namespace. See [Service Bus and Event Hubs messaging](#service-bus-and-event-hubs-messaging). |
| IoT Hub | `Microsoft.Devices` | Yes, port 10015 (HTTPS API) and 8883 (MQTT over TLS) |

ARM supports creating, reading, updating and deleting event subscriptions at subscription, resource group, topic and storage account scope. Ordinary reads show the webhook base address. POST to `getFullUrl` on the event subscription with a supported Event Grid API version to read the full address. Role checks require `Microsoft.EventGrid/eventSubscriptions/getFullUrl/action`, or `Microsoft.EventGrid/systemTopics/eventSubscriptions/getFullUrl/action` for system topics. A read-only lock blocks the action. The action refuses destinations that do not have a webhook address.

### Credential review coverage

The ARM write-only conformance cases name credential fields independently of the response rule table. The table below records the local API cases and the paths reviewed for this change. API versions identify the local requests. They do not establish what a live service returns.

| Local API case | Reviewed properties |
|---|---|
| Synapse workspaces, `2021-06-01` | `sqlAdministratorLoginPassword` |
| SQL servers and auditing settings, `2023-08-01` | Administrator password and auditing storage access key |
| MySQL and PostgreSQL flexible servers | `administratorLoginPassword` |
| Key Vault ARM secrets, `2023-07-01` | `value` |
| App managed environments and environment storage, `2024-03-01` | Log Analytics shared key, Application Insights and Dapr credentials, custom domain certificate and password, Datadog key and Azure Files account key |
| Dapr components, Container Apps and jobs, 2025-01-01 | Literal secret values in the resource, deployment history and grading. Authorized secret actions still return stored values. |
| IoT Hubs, `2023-06-30` | Routing endpoint connection strings and keys, default storage endpoint connection string |
| Service Bus, `2022-10-01-preview`, and Event Hubs, `2024-01-01` | Namespace and entity authorization rule keys |
| Event Grid, `2022-06-15` | `destination.properties.endpointUrl` and secret delivery header values, including identity destinations |
| Logic workflows, `2019-05-01` | Inline values of secure workflow parameters |
| API Management, `2022-08-01` | Subscription keys, logger credentials, cache connection strings and service certificate credentials |
| Data Factory linked services, `2018-06-01` | SecureString values anywhere below linked service properties |
| App Service sites, slots and mount configuration, `2023-12-01` | Storage mount access keys |
| Redis, `2024-11-01` | Backup storage connection strings and access keys |

The following checks remain open. Local provider metadata supplies versions, but it does not describe which values the service returns.

| API case for follow-up | Properties to verify | Local evidence |
|---|---|---|
| Data Migration projects and tasks, `2022-03-30-preview` | Passwords in `sourceConnectionInfo` and `targetConnectionInfo`, including task `properties.input` | The local runner filters password fields in its output. Project and task ARM response behavior still needs a capture. |
| API Management backends, service case `2022-08-01` | `properties.credentials.authorization.parameter`, `properties.credentials.header` and `properties.credentials.query` | The local gateway consumes credential settings. The backend response schema for this version still needs verification. |
| Data Factory pipelines, `2018-06-01`, and Logic workflows, `2019-05-01` | Secure parameter `properties.parameters.*.defaultValue` on pipelines and `properties.definition.parameters.*.defaultValue` on workflows | Local linked service and inline workflow parameter tests cover other fields. |
| App managed environments, local case `2024-03-01` | OTLP destination headers under `properties.openTelemetryConfiguration.destinationsConfiguration` | Local cases cover the Datadog key. The OTLP property and response schema still need verification against a version that supports them. |

Release evidence still needs an independent reconciliation of the modelled resource inventory against versioned API descriptions and captured responses. The Terraform acceptance case requires the pinned provider to apply, refresh and return exit code 0 for an unchanged plan. It also requires exit code 2 for an intentional change, a clean plan after applying it, and cleanup. Event Grid action and delivery tests cover separate behavior. Webhook delivery does not yet apply configured static headers.


## Security and identity

| Service | Resource provider | Local data plane |
|---|---|---|
| Key Vault secrets and keys | `Microsoft.KeyVault` | Yes, port 10003. Bearer `globalstack-local-token`. |
| Managed identities and role assignments | `Microsoft.ManagedIdentity`, `Microsoft.Authorization` | Token endpoint on the management API |
| Entra ID authority and Microsoft Graph | none | Yes, ports 10012 and 10013 |
| Azure Policy | `Microsoft.Authorization`, `Microsoft.PolicyInsights` | No listener |

### Policy report

```bash
npx globalstack policy report
```

The report lists every non-compliant resource with the policy, its assignment and effect, and the field that failed with its value. Policies in `DoNotEnforce` mode are included, and exempt resources are only counted. `--json` prints it as JSON. The exit code is `0` without a violation, `1` with one, and `2` when there is no report or when no violation was found but a policy could not be evaluated.

A policy rule describes what is not allowed, so a resource fails when the `if` of the rule holds. The fields that failed are those of the conditions that made it hold:

| In the rule | Fields listed |
|---|---|
| `allOf` | Those of every item, because all of them held |
| `anyOf` | Those of the first item that held. Later items are not evaluated |
| `not` | Those of the conditions below it that did not hold. The report says `requires` for these, and `flags` for the others |
| `count` | The array that was counted |
| `value` | The expression, because there is no field |
| `auditIfNotExists`, `deployIfNotExists` | No field: the type of the related resource that is missing or does not meet the existence condition |

Conditions on `type` and `kind` select resources and are left out, unless the rule has no other. Secret values are shown as `********`.

The fields are in this report only. The policy states that Azure clients read do not have them. With the grader interface on, the command stops working unless `GLOBALSTACK_ALLOW_AGENT_ADMIN=1`.

## Integration and configuration

| Service | Resource provider | Local data plane |
|---|---|---|
| API Management | `Microsoft.ApiManagement` | Yes, port 10007. Forwards configured operations to the API's backend. Not full policy support. |
| App Configuration | `Microsoft.AppConfiguration` | Yes, port 8483 |
| Logic Apps | `Microsoft.Logic` | No listener. Workflow runs are started through the management API. |
| Data Factory | `Microsoft.DataFactory` | No listener. Pipeline runs are started through the management API. |
| Durable Task Scheduler | `Microsoft.DurableTask` | [Durable Functions with a deployed scheduler](#durable-functions-with-a-deployed-scheduler) |

## Networking and delivery

| Service | Resource provider | Local data plane |
|---|---|---|
| Virtual networks, private endpoints, private DNS | `Microsoft.Network` | No listener. Modelled for reference and access checks between emulated services. |
| NAT Gateway | `Microsoft.Network` | No listener |
| DNS zones and record sets | `Microsoft.Network` | No listener. Records are stored, not served over DNS. |
| Application Gateway, Load Balancer, public IP addresses | `Microsoft.Network` | No listener |
| Front Door and CDN | `Microsoft.Cdn` | Yes, port 10004 |
| Web Application Firewall policies | `Microsoft.Network`, `Microsoft.Cdn` | Evaluated on the Front Door listener |

## Monitoring

| Service | Resource provider | Local data plane |
|---|---|---|
| Log Analytics and Application Insights | `Microsoft.OperationalInsights`, `Microsoft.Insights` | Yes, port 10011 (ingestion and queries). Component `currentbillingfeatures` supports GET and PUT. The emulator stores the data volume cap without enforcing it. |
| Metric alerts, action groups, activity log alerts | `Microsoft.Insights` | No listener |
| Activity log and diagnostic settings | `Microsoft.Insights` | No listener. See [Activity log](#activity-log). |

### Activity log

`az monitor activity-log list` and `GET /subscriptions/{id}/providers/Microsoft.Insights/eventtypes/management/values?api-version=2015-04-01` list the writes, deletions and actions sent to the management API, with those that were refused or failed. Reads are not logged. Each request has a `BeginRequest` and an `EndRequest` event with one correlation ID, newest first, as recorded on Azure for a sample of operations.

- Both events can be read as soon as the request has been answered, and not before. Azure takes some minutes.
- `$filter` needs a start time of at most 90 days ago. It also takes an end time and `resourceGroupName`, `resourceUri`, `resourceProvider` or `correlationId`, and the `resourceId`, `caller` and `status` that the Azure CLI sends. `resourceUri` matches the resource itself, not its children. Other known filters give 501.
- `$select` takes the fields recorded on Azure, and gives `501` for `caller`, `category`, `channels`, `resourceType` and `tenantId`. `category` and `id` are always there, and a time that was not selected is `0001-01-01T00:00:00`. A page holds 200 events and `nextLink` leads to the next.
- The caller is the principal of the token when role checks are on, and the local identity otherwise. Role checks ask for `Microsoft.Insights/eventtypes/values/read` on the subscription.
- Request and response bodies, error messages and most token claims are left out, because they can hold secrets. A failed event has the error code. Localized names repeat the plain name.
- A template deployment is one operation. The resources it writes have no events of their own, and an operation answered with 202 has no later event for its completion. Requests without a valid token, those answered with `501` and paths that match no known operation are not logged, nor are answers that a [fault plan](../evaluation/fault-injection.md) gives in place of the management API.
- The newest 5,000 requests are kept, or fewer when they take more than 8 MiB of text. They are lost at a restart, also with a state directory. A grader reset clears them, and a grader snapshot holds them.

### Recorded calls

`GET /_globalstack/calls` on the management port returns the HTTP calls between resources that the emulator recorded, oldest first. Calls between one function and one queue:

```bash
curl -H 'Authorization: Bearer globalstack-local-token' 'http://127.0.0.1:4770/_globalstack/calls?source=orders-func.azurewebsites.net&target=ordersdata.queue.core.windows.net/orders'
```

| Filter | Value |
|---|---|
| `source` | The host name of the caller, such as `<app>.azurewebsites.net`, or `client` for a program outside the emulator |
| `target` | The host name called. A path can follow; it also selects what is below it. Letter case, percent-encoding and dot segments make no difference, `localhost` and `127.0.0.1` are the same host, and a port counts only when both sides have one other than 80 and 443. |
| `operation` | The HTTP method. A message is sent to a queue with `POST` and received or peeked with `GET`. |
| `since`, `until` | The time at which the call began, such as `2026-01-31T12:00:00Z` |

A filter that is unknown, malformed or repeated is refused with `400`. A call has `seq` (the order in which calls began), `time`, `source`, `target`, `operation`, `path` without its query and cut after 200 characters, `kind`, `status` and `durationMs`. The last two are `null` while the call is in progress, and `status` is `0` when the connection ended early. Keys and tokens that are part of a path are shown.

`gaps` lists reasons why a call that matches the filters can be missing. An empty `value` means "no such call" only when `gaps` is empty, which needs all of these:

- A `source` and a `target` between which GlobalStack records every call, as listed below. For any other pair the gap names the targets that this source has, or says that the source is unknown.
- A `since` that is not before the start of the record, not before the two were deployed and connected as they are now, and not in the future. The record starts with the emulator and holds the newest 2,000 finished calls. A Functions host polls its queues and storage all the time, so older calls can be gone soon.

The answer has the `time` of the emulator. Deploy first, wait until the app runs, and use that time as the next `since`, and as `until` when you set one: the clock of the test can differ.

| Source | Targets without a gap |
|---|---|
| A Function App that runs in a container | The storage account of its host, the storage accounts named in its settings and connections, and the key vault if it holds the host keys |
| A Container App that runs in a container | The Blob Storage accounts named in its settings |
| An API gateway | The hosts in the service URLs of its APIs and in its backends, except a host it also asked for signing keys |
| An ingress or load balancer host of a local Kubernetes cluster | Its nodes |
| `client` | API gateways, container apps, and Front Door, CDN, application gateway, load balancer and Kubernetes hosts |
| `<system topic>.eventgrid.azure.net` | Function Apps |

Everything else gives a gap: calls that your own programs send straight to storage, a key vault or another service, the calls of apps that you run yourself, and the calls of web apps. Front Door and CDN endpoints answer with their routing and do not call their origin here. Calls that were recorded are listed all the same. A call that reaches a gateway or a container app from another gateway is listed twice there, once with the source `client`.

#### Assertions in tests

The npm package has assertions for `node:test`, Jest and other JavaScript frameworks:

```js
import { assertCalled, assertCalledInOrder, assertNotCalled, recordedCalls } from 'globalstack-azure/testing/calls.cjs';

const { time: since } = await recordedCalls();
const source = 'orders-func.azurewebsites.net', queue = 'ordersdata.queue.core.windows.net';
// Run the code under test here.
await assertCalled({ source, target: `${queue}/orders`, operation: 'POST', since });
await assertCalledInOrder([{ source, target: `${queue}/orders`, since }, { source, target: `${queue}/invoices`, since }]);
await assertNotCalled({ source, target: `${queue}/orders-poison`, since });
```

CommonJS test files load it with `require`. For pytest and unittest, copy the one Python file, which needs only the standard library, next to your tests:

```bash
cp node_modules/globalstack-azure/testing/globalstack_calls.py tests/
```

```python
from globalstack_calls import assert_called, assert_called_in_order, assert_not_called, recorded_calls

since = recorded_calls()["time"]
# Run the code under test here.
assert_called({"source": source, "target": f"{queue}/orders", "operation": "POST", "since": since})
```

- `assertCalled` and `assertCalledInOrder` wait up to 2 seconds for calls to finish (`timeoutMs`, in Python `timeout` in seconds) and return them, so a test can check their `status`. A refused call counts as a call. The order is that in which the calls began.
- `assertNotCalled` needs `since` and does not wait. It fails on a call in progress and whenever `gaps` is not empty. When work goes on in the background, first wait for a sign that it is done.
- The helpers use `GLOBALSTACK_ENDPOINT` (default `http://127.0.0.1:4770`) and, with role checks, `GLOBALSTACK_AZURE_ACCESS_TOKEN`. The options `endpoint` and `accessToken` (`access_token`) replace them.
- `recordedCalls` (`recorded_calls`) returns the answer of the route, with the time to use as `since`.

## AI and data

| Service | Resource provider | Local data plane |
|---|---|---|
| Azure AI Search | `Microsoft.Search` | Yes, port 10006. Bounded query support; semantic ranking needs `GLOBALSTACK_LOCAL_MODELS_URL`. |
| Azure OpenAI and AI Content Safety | `Microsoft.CognitiveServices` | Yes, port 10008. Needs a backend for generated text: a local model server, a proxy to real Azure OpenAI, or recorded responses. See [Configuration](../configuration.md#azure-openai). |
| Azure Databricks | `Microsoft.Databricks` | Yes, port 10017. Job runs start a Spark container and need Docker workloads. |
| Azure Digital Twins | `Microsoft.DigitalTwins` | [Models, twins, relationships and queries on port 4770](#digital-twins). |

## Digital Twins

Deploy a `Microsoft.DigitalTwins/digitalTwinsInstances` resource. Set `TWIN_HOST` to `properties.hostName` from its management response. Set `TOKEN` to your local access token. With role checks enabled, use a signed token for `https://digitaltwins.azure.net`. Assign the Data Reader role for reads or the Data Owner role for writes at the instance or a parent scope.

```bash
curl --fail-with-body -H "Host: $TWIN_HOST" -H "Authorization: Bearer $TOKEN" \
  'http://127.0.0.1:4770/models?api-version=2023-10-31'
```

With the emulator HTTPS proxy configured, send requests to `https://$TWIN_HOST` through it. The instance must allow public network access.

Create, list, read and delete models. Create or replace, read, patch and delete twins, with a limit of 32,768 UTF-8 bytes for PUT and PATCH bodies and for the twin after a patch. Create or replace, list, read and delete relationships. Model uploads require an ID and reject an ID already stored. Twin creation checks that a supplied model exists. The router does not compile DTDL or check twin properties against it. Queries support only `SELECT * FROM DIGITALTWINS` with optional surrounding whitespace and case differences. Event routes are outside this surface.

## Static Web Apps

Create a `Microsoft.Web/staticSites` resource and set `DEPLOYMENT_TOKEN` to the deployment token from `listSecrets`. Build the site and zip the contents of its output directory as `dist.zip`. With the emulator on its [default ports](../endpoints.md), upload the archive to production.

```bash
curl -X POST "http://127.0.0.1:10014/_globalstack/staticsites/deploy?environment=production" \
  -H "authorization: $DEPLOYMENT_TOKEN" -H "content-type: application/zip" --data-binary @dist.zip
```

Use the site's `defaultHostname`, a preview hostname or a custom domain. Open `http://<hostname>.localhost:10014` without changing DNS. Include `staticwebapp.config.json` in the archive to configure routing. The local sign-in form at `/.auth/login/{provider}` uses roles from `createUserInvitation`. Requests to `/api/*` go to a linked Function App or the origin in `GLOBALSTACK_STATIC_WEB_APPS_API_ORIGIN`.

## Virtual machines and instance metadata

ARM supports selected operations on VMs, scale sets, managed disks and network interfaces. With Docker workloads enabled, each supported Ubuntu VM or scale set instance runs in a container that starts and stops with the VM. Other images provide management records only. The VM runtime can pull missing images.

At first boot, GlobalStack runs a subset of cloud-init from `osProfile.customData`. Run Command and the CustomScript extension execute inside the container. Docker volumes mount at `/datadisks/lun<N>`.

For host-only tests, keep the default loopback binding (`127.0.0.1`). For VM containers, set `GLOBALSTACK_IMDS_HOST` to the Docker bridge address. A bridge-only listener cannot accept loopback requests. To serve both, set `GLOBALSTACK_IMDS_HOST=0.0.0.0` only on a trusted host. This exposes the listener on all IPv4 interfaces.

GlobalStack supplies a local metadata endpoint through `AZURE_POD_IDENTITY_AUTHORITY_HOST` and `GLOBALSTACK_IMDS_ENDPOINT`. From inside a VM, run

```bash
curl -H Metadata:true "$GLOBALSTACK_IMDS_ENDPOINT/metadata/instance?api-version=2021-02-01"
```

The service identifies the VM by container address. From the host, use loopback on the [configured port](../configuration.md) and add `x-globalstack-imds-caller: <VM resource ID>`. Instance and identity requests require `Metadata: true`. Version discovery at `/metadata/versions` and the loopback trust document at `/_globalstack/trust` are exceptions. The trust document describes the local signing key for tokens from `/metadata/identity/oauth2/token`.

## App workloads

Function Apps, Container Apps and web apps are records by default. With `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1`, `globalstack start` runs the ones that name a container image:

| Resource | Image comes from | Where it answers |
|---|---|---|
| Function App | `siteConfig.linuxFxVersion` set to `DOCKER|<image>` | Functions port 7071, host `<app>.azurewebsites.net` |
| Web app (Linux) | `siteConfig.linuxFxVersion` set to `DOCKER|<image>` | Functions port 7071, host `<app>.azurewebsites.net` |
| Container App | `template.containers[0].image` | Container Apps port 10018, host header set to the app's ingress FQDN |

```bash
curl -H 'Host: my-api.my-group.globalstack.local' http://127.0.0.1:10018/
```

Limits:

- The image must already be in the local Docker image store (`docker images`). GlobalStack never pulls. When it is missing, the app is not started and the reason is written to the emulator's error output.
- A Function App needs identity-based host storage on a deployed account: `AzureWebJobsStorage__accountName` and `AzureWebJobsStorage__credential=managedidentity`, with the storage roles assigned. A connection string in `AzureWebJobsStorage` is refused.
- A Container App needs one container, single revision mode, exactly one replica, an HTTP readiness probe on the ingress target port, and at most 2 CPUs and 4Gi. Other templates are not started. Only external HTTP ingress is served.
- Each app runs on an internal Docker network with no internet access. Function Apps and Container Apps get a managed identity endpoint (`IDENTITY_ENDPOINT`), and a setting whose value is the blob endpoint of a deployed storage account (`https://<account>.blob.core.windows.net/`) is served to the app under that host name, with role assignments enforced. Other Azure hosts (Key Vault, Service Bus, databases, Azure OpenAI, other apps) are not reachable from the app in the default process.
- A Function App's own Functions host fires its timer, queue and blob triggers and writes queue and blob output bindings, as on Azure. Host storage is reachable, and so is an identity-based storage connection on a deployed account in the app's subscription: `<prefix>__accountName`, `<prefix>__blobServiceUri`, `<prefix>__serviceUri` or `<prefix>__queueServiceUri`. In the container an `__accountName` setting is replaced by the matching service URI settings, because an account name alone always means port 443. Blob triggers use the default polling source and find new blobs by container scans; GlobalStack writes no Storage Analytics logs. A blob trigger needs one more role for the app's identity on host storage: Storage Account Contributor (Contributor or Owner also work), because the Functions host turns on Blob service write logging there and no data role may do that. Without it the host does not start. Event Grid triggers receive events from storage system topics and from custom topics (EventGridEvent schema) whose subscription has an `AzureFunction` destination. Neither kind is delivered to a site whose `publicNetworkAccess` is `Disabled`. For custom topics at most 8 deliveries run at once and 1,000 events wait; events published beyond that are acknowledged and not delivered to the function, and each one is named on the emulator's error output. Service Bus, Event Hubs and Cosmos DB triggers, blob triggers with `source: EventGrid`, and storage bindings that use a connection string do not run; each one is named on the emulator's error output when the app starts.
- A Function App or web app starts again with the new values when its app settings change, also when they are written to `config/appsettings` or `config/web`. A `PUT` of `config/web` keeps the fields it leaves out, replaces a nested object as a whole, and clears a field that is `null`, but for `appSettings` and `connectionStrings` `null` keeps the list and `[]` clears it. What Azure does with fields that are left out is not established.
- Web apps get no managed identity endpoint and no route to Azure hosts. Built-in runtime stacks run only when their stack image is already local.
- A built-in stack runs the zip or jar package you deploy to `<app>.scm.azurewebsites.net`. Include the dependencies, because nothing is built. The deployment to a running app succeeds when the new version has started, so an async deployment stays pending until then. When the app does not start, the deployment fails with the reason in its log and GlobalStack starts the previous version again if it can. Without Docker workloads, or for a stack that does not run locally, the answer is 501 and nothing is deployed. A stopped app that could run stores the package and runs it when you start it. The deployment then reports only that the content is stored. An app with a custom container refuses packages.
- Function Apps do not run zip packages. A zip deployment is refused with 501, or with 503 when the app names a container image whose worker is not running. Use a container image, or your own Functions host through `GLOBALSTACK_FUNCTIONS_WORKERS_FILE`.
- Identities work for resources in the local subscription (`GLOBALSTACK_AZURE_SUBSCRIPTION_ID`).
- An app is not started when less than `GLOBALSTACK_MIN_FREE_DISK_GIB` (default 2) of disk is free.
- An app that could not start keeps answering 503 on its listener.

## Service Bus and Event Hubs messaging

Service Bus and Event Hubs namespaces are management records by default: the resources and their keys exist, and nothing listens for AMQP. `globalstack start` serves their messaging protocols when two variables are both set:

- `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1`, because the protocols are served by containers.
- `GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y`, because those containers are Microsoft's Service Bus emulator, Event Hubs emulator and SQL Server image, which start only after their license terms are accepted. Read the terms linked in [Configuration](../configuration.md#microsoft-license-terms) first. GlobalStack never sets this for you.

With either one missing nothing is started, the AMQP listeners do not open, and creating a namespace writes one line to the emulator's error output that names the missing variable.

With both set, creating a namespace through the management API starts one emulator for it: Microsoft's Service Bus emulator with a SQL Server container, or Microsoft's Event Hubs emulator with an Azurite container. The queues, topics, subscriptions and rules, or event hubs and consumer groups, deployed under the namespace are loaded into it. Deleting the namespace, or stopping GlobalStack, removes its containers and network.

There are two ways to connect:

| Route | Connection string | Needs |
|---|---|---|
| Loopback port of the namespace | The `connectionString` of the namespace in `GET /_globalstack/health` under `messaging.namespaces`, also printed when the namespace is ready. It has the form `Endpoint=sb://127.0.0.1:<port>;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;`. | Nothing else. The port is chosen when the namespace is created and stays until it is deleted. |
| Azure host name, `<namespace>.servicebus.windows.net`, over TLS | `primaryConnectionString` from the namespace's `listKeys`, unchanged | The HTTPS listener (`--tls` or `GLOBALSTACK_TLS_PORT`), which also opens the AMQPS listener on port 5671 (`GLOBALSTACK_AMQPS_PORT`); the host name resolving to GlobalStack, for example with a hosts file entry; and the client trusting the local certificate. |

An Event Hubs namespace also has a loopback Kafka port, `kafkaPort` in the health response.

```bash
curl -s http://127.0.0.1:4770/_globalstack/health | jq '.messaging'
```

With [role checks](../evaluation/role-checks.md) or the [grader interface](../evaluation/grader-interface.md) on, this part of the answer needs the token of the administrator or the grader, as the [inspection routes](../endpoints.md#inspection-routes) do. Add `-H "Authorization: Bearer $GLOBALSTACK_AZURE_ACCESS_TOKEN"` or the grader token.

Limits:

- The emulators do not check SAS keys or tokens: any key name and key is accepted on both routes, so the keys from `listKeys` work and so does a wrong key. Authorization rules and their rights are not enforced. Do not bind the AMQPS listener to an address other machines can reach.
- GlobalStack does not pull images. The four images, pinned by digest in `packages/azure-data-plane/src/messaging-emulators.mjs`, must be in the local Docker image store. When one is missing the namespace fails and the message gives the `docker pull` command.
- At most 3 Service Bus namespaces and 3 Event Hubs namespaces run at once. A further one stays a management record and its state in the health response is `failed`.
- Service Bus emulator quotas: 50 queues and topics per namespace, 50 subscriptions per topic, lock duration from 5 seconds to 5 minutes, message time to live at most 1 hour, duplicate detection window at least 20 seconds. Values outside a range are clamped to it. Partitioned entities and auto-delete on idle are not applied. The emulator's own administration endpoint is not exposed, so SDK administration clients cannot create entities; deploy them through the management API. `forwardTo` is applied only when the target is a queue or topic of the same namespace.
- Event Hubs emulator quotas: 10 event hubs per namespace, 32 partitions and 20 consumer groups per event hub.
- The emulators read their entities at start. Creating, changing or deleting an entity restarts the namespace's emulator a moment later: open connections drop, a Service Bus namespace loses the messages it held, and the namespace is unavailable for about 25 seconds. Deploy the entities before you send.
- A namespace takes about 25 seconds to become ready for Service Bus and about 12 seconds for Event Hubs on a development machine. A connection made earlier waits for it. A Service Bus namespace uses about 800 MB of memory, most of it SQL Server, and an Event Hubs namespace about 170 MB.
- Messages are not part of saved state or grader snapshots. After a restart with `GLOBALSTACK_STATE_DIR`, the emulators start again, empty.
- When a Service Bus and an Event Hubs namespace have the same name, the host name route refuses both; use the loopback ports.
- Events sent over AMQP or Kafka are separate from GlobalStack's own Event Hubs REST surface, which IoT Hub routing and Event Grid delivery use. Function App triggers in the default process are not connected to these emulators.
- A namespace whose emulator could not start refuses AMQP connections with an error that carries the reason. Deploying the namespace again retries it.

## Checking a running instance

The emulator reports its own registry, without a token:

```bash
curl -s http://127.0.0.1:4770/_globalstack/capabilities
curl -s http://127.0.0.1:4770/_globalstack/coverage
```

A resource type that is not in the registry is rejected with `501 GlobalStackResourceTypeNotEmulated`.

## Per-service notes

Setup steps for individual services are kept where they already exist:

- Functions host binding, storage and Key Vault token trust, IoT Hub MQTT, API Management and Search limits: `packages/azure-data-plane/README.md`.

### Durable Functions with a deployed scheduler

Enable Docker workloads and load the [pinned scheduler emulator image](../../packages/azure-data-plane/src/durable-task-scheduler.mjs) into the local Docker image store. Deploy a scheduler and task hub through the management API. Attach a managed identity to the Function App and grant it Durable Task Data Contributor on the hub or scheduler.

Deploy the app with its code in a local Functions container image. Configure the Durable Functions storage provider as `azureManaged` and use deployed host storage with managed identity. Set these app settings.

```text
TASKHUB_NAME=support
DURABLE_TASK_SCHEDULER_CONNECTION_STRING=Endpoint=<scheduler properties.endpoint>;Authentication=ManagedIdentity;ClientID=<identity client ID>
```

Configure the host to use `%TASKHUB_NAME%` as the hub name and `DURABLE_TASK_SCHEDULER_CONNECTION_STRING` as the connection setting. Call the app to start an orchestration. Apps using the same scheduler and hub share one local engine. Each call checks the deployed hub and the caller's role.

Worker restarts preserve running orchestrations. State lives in memory and ends when the engine stops. Snapshots omit orchestration state. There is no local dashboard or capacity model. Scheduler IP allowlists are outside this local path.

## Azure Files

Deploy a storage account and a file share through ARM. Use the account key and set
`AZURE_STORAGE_CONNECTION_STRING` with an explicit `FileEndpoint` for FileREST.
For an emulator on port 4770, replace the account and key in this example.

```sh
export AZURE_STORAGE_CONNECTION_STRING='DefaultEndpointsProtocol=http;AccountName=example;AccountKey=LOCAL_KEY;FileEndpoint=http://example.file.localhost:4770'
az storage directory create --share-name content --name work
az storage file upload --share-name content --path work/file.bin --source file.bin
az storage file list --share-name content --path work
az storage file download --share-name content --path work/file.bin --dest downloaded.bin
az storage file delete --share-name content --path work/file.bin
az storage directory delete --share-name content --name work
```

FileREST supports share properties, directory creation and properties, paged
listing, and deletion of empty directories. It supports file creation,
range writes and clears, whole and ranged reads, properties, and deletion.
Names keep their original case. Lookup ignores case.

Files can declare up to 4 TiB. Only written pages occupy storage. The emulator
allows up to 256 MiB of allocated file pages and 50,000 files and directories
across all accounts. Range writes are limited to 4 MiB and reads to 32 MiB per
request. Use ranges for larger downloads. Shares follow emulator state saves
and snapshots. ARM share quotas are reported as properties.

FileREST accepts Shared Key and account SAS. There is no SMB or NFS server.
Bearer tokens, service SAS, share snapshots, and quota enforcement are unavailable.
