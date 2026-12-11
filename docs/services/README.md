# Services

This page lists the Azure services GlobalStack emulates and how deep the emulation goes. It is drawn from the capability registry in `packages/core/src/azure-tier1-capabilities.mjs` and from the listeners the emulator opens. The generated [service scope](../SERVICE-SCOPE.md) has the exact resource types and the known gaps of every entry.

## How to read the table

**Management API** means you can create, read, update and delete the service's resources through ARM requests on port 4770, directly or from a template. Every service in the table has this.

**Local data plane** says whether an application can also use the resource:

- **Yes, port N**: `npx globalstack start` opens a listener for it. Requests are routed by `Host` header, see [Endpoints](../endpoints.md).
- **Needs a backend**: the data plane works when you supply the named backend.
- **Needs Docker workloads**: the resource runs as a container when `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` is set, and is a record only without it.
- **No listener**: the default process opens no port for the service. Its resources can be deployed and read back, and other resources can reference them. Any behavior beyond that happens inside the emulator and is described in [service scope](../SERVICE-SCOPE.md).
- **Not yet verified**: the code has a local runtime for the service, but this documentation pass did not confirm how to reach it from the default process.

A "Yes" does not mean the whole Azure API of that service. Each data plane covers a bounded set of operations and returns `501` for the rest.

## Cloud validation

No service is marked cloud-validated. In the registry, `cloudValidated` is `false` for every capability.

Cloud-validated would mean that the relevant behavior of the service has been captured from real Azure and the emulator is tested against those captures, as defined in the [conformance model](../CONFORMANCE-MODEL.md). Today, parts of each service are checked against captured Azure responses and the rest is implemented from public API documentation. Treat a passing local run as a fast first check, not as proof that the same deployment succeeds in Azure.

## Storage

| Service | Resource provider | Local data plane |
|---|---|---|
| Storage accounts and Blob storage | `Microsoft.Storage` | Yes, port 10000. Shared Key. |
| Queue storage | `Microsoft.Storage` | Yes, port 10001 |
| Table storage | `Microsoft.Storage` | Yes, port 10002 |
| Azure Files | `Microsoft.Storage`, `Microsoft.NetApp` | Not yet verified |

## Compute and containers

| Service | Resource provider | Local data plane |
|---|---|---|
| Azure Functions | `Microsoft.Web` | Yes, port 7071. Built-in HTTP routing for deployed apps, or your own Functions host through `GLOBALSTACK_FUNCTIONS_WORKERS_FILE`. A container Function App runs with Docker workloads, see [app workloads](#app-workloads). |
| App Service web apps | `Microsoft.Web` | Yes, port 7071 (shared with Functions). A container web app runs with Docker workloads, see [app workloads](#app-workloads). |
| Static Web Apps | `Microsoft.Web` | Yes, port 10014. Upload built output as a zip; GlobalStack does not build the app. |
| Container Apps | `Microsoft.App` | Port 10018, only with Docker workloads, see [app workloads](#app-workloads). Without them apps are records only. |
| Azure Kubernetes Service | `Microsoft.ContainerService` | Port 10005. Real clusters need Docker workloads. |
| Virtual machines, scale sets, managed disks | `Microsoft.Compute` | Needs Docker workloads. Linux VMs from Canonical Ubuntu 22.04 or 24.04 images only. Instance metadata on port 10016. |
| Container Registry | `Microsoft.ContainerRegistry` | Not yet verified |
| Container Instances | `Microsoft.ContainerInstance` | Needs Docker workloads. One Linux container per group; state and logs are read through the management API. No port is published on the host. |

## Databases

| Service | Resource provider | Local data plane |
|---|---|---|
| Cosmos DB for NoSQL | `Microsoft.DocumentDB` | Needs a backend: PostgreSQL through `GLOBALSTACK_COSMOS_POSTGRES_URL`, then port 8081 |
| Azure Database for PostgreSQL flexible server | `Microsoft.DBforPostgreSQL` | Needs a backend: a PostgreSQL server at `GLOBALSTACK_POSTGRES_ENDPOINT`. The Compose file includes one. |
| Azure Database for MySQL flexible server | `Microsoft.DBforMySQL` | Needs a backend: a MySQL server at `GLOBALSTACK_MYSQL_ENDPOINT`. The Compose file includes one. |
| Azure SQL Database | `Microsoft.Sql` | Not yet verified |
| Azure Cache for Redis | `Microsoft.Cache` | Not yet verified |
| Synapse dedicated SQL pool | `Microsoft.Synapse` | Not yet verified |
| Database Migration Service | `Microsoft.DataMigration` | No listener of its own. Runs against the PostgreSQL and MySQL backends. |

## Messaging and events

| Service | Resource provider | Local data plane |
|---|---|---|
| Event Grid | `Microsoft.EventGrid` | Yes, port 6010 |
| Service Bus queues and topics | `Microsoft.ServiceBus` | Not yet verified |
| Event Hubs | `Microsoft.EventHub` | Not yet verified |
| IoT Hub | `Microsoft.Devices` | Yes, port 10015 (HTTPS API) and 8883 (MQTT over TLS) |

## Security and identity

| Service | Resource provider | Local data plane |
|---|---|---|
| Key Vault secrets and keys | `Microsoft.KeyVault` | Yes, port 10003. Bearer `globalstack-local-token`. |
| Managed identities and role assignments | `Microsoft.ManagedIdentity`, `Microsoft.Authorization` | Token endpoint on the management API |
| Entra ID authority and Microsoft Graph | none | Yes, ports 10012 and 10013 |
| Azure Policy | `Microsoft.Authorization`, `Microsoft.PolicyInsights` | No listener |

## Integration and configuration

| Service | Resource provider | Local data plane |
|---|---|---|
| API Management | `Microsoft.ApiManagement` | Yes, port 10007. Forwards configured operations to the API's backend. Not full policy support. |
| App Configuration | `Microsoft.AppConfiguration` | Yes, port 8483 |
| Logic Apps | `Microsoft.Logic` | No listener. Workflow runs are started through the management API. |
| Data Factory | `Microsoft.DataFactory` | No listener. Pipeline runs are started through the management API. |
| Durable Task Scheduler | `Microsoft.DurableTask` | Not yet verified |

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
| Log Analytics and Application Insights | `Microsoft.OperationalInsights`, `Microsoft.Insights` | Yes, port 10011 (ingestion and queries) |
| Metric alerts, action groups, activity log alerts | `Microsoft.Insights` | No listener |
| Activity log and diagnostic settings | `Microsoft.Insights` | No listener |

## AI and data

| Service | Resource provider | Local data plane |
|---|---|---|
| Azure AI Search | `Microsoft.Search` | Yes, port 10006. Bounded query support; semantic ranking needs `GLOBALSTACK_LOCAL_MODELS_URL`. |
| Azure OpenAI and AI Content Safety | `Microsoft.CognitiveServices` | Yes, port 10008. Needs a backend for generated text: a local model server, a proxy to real Azure OpenAI, or recorded responses. See [Configuration](../configuration.md#azure-openai). |
| Azure Databricks | `Microsoft.Databricks` | Yes, port 10017. Job runs start a Spark container and need Docker workloads. |
| Azure Digital Twins | `Microsoft.DigitalTwins` | Not yet verified |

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
- Web apps get no managed identity endpoint and no route to Azure hosts. Built-in runtime stacks run only when their stack image is already local.
- Identities work for resources in the local subscription (`GLOBALSTACK_AZURE_SUBSCRIPTION_ID`).
- An app is not started when less than `GLOBALSTACK_MIN_FREE_DISK_GIB` (default 2) of disk is free.
- An app that could not start keeps answering 503 on its listener.

## Checking a running instance

The emulator reports its own registry, without a token:

```bash
curl -s http://127.0.0.1:4770/_globalstack/capabilities
curl -s http://127.0.0.1:4770/_globalstack/coverage
```

A resource type that is not in the registry is rejected with `501 GlobalStackResourceTypeNotEmulated`.

## Per-service notes

Setup steps for individual services are kept where they already exist:

- Static Web Apps, virtual machines and instance metadata: the repository `README.md`.
- Functions host binding, storage and Key Vault token trust, IoT Hub MQTT, API Management and Search limits: `packages/azure-data-plane/README.md`.
