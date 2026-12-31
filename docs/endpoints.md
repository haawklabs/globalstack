# Endpoints

`npx globalstack start` opens one listener per service. Every listener binds `127.0.0.1` unless you change the host. `npx globalstack status` prints the ports of a running instance, and the health response at `/_globalstack/health` lists them as JSON.

`npm start` opens only the management API. The container image runs the full process but its documented `docker run` command publishes only port 4770; add `-p` options for the other ports you need.

The management endpoint also serves `GET /v1.0/servicePrincipals` for the local service principal only, filtered by `servicePrincipalNames` or `appId`, and accepts its object ID as a path segment.

## Port table

| Service | Default | Variable | Routed by `Host` |
|---|---|---|---|
| Management API (ARM) | `http://127.0.0.1:4770` | `GLOBALSTACK_ARM_PORT` | No |
| Management API over HTTPS (off unless `--tls`) | `https://localhost:4771` | `GLOBALSTACK_TLS_PORT` | Also `<account>.<service>.localhost` and `<vault>.vault.localhost` |
| Blob storage | `http://127.0.0.1:10000` | `GLOBALSTACK_BLOB_PORT` | `<account>.blob.core.windows.net` |
| Queue storage | `http://127.0.0.1:10001` | `GLOBALSTACK_QUEUE_PORT` | `<account>.queue.core.windows.net` |
| Table storage | `http://127.0.0.1:10002` | `GLOBALSTACK_TABLE_PORT` | `<account>.table.core.windows.net` |
| Key Vault | `http://127.0.0.1:10003` | `GLOBALSTACK_KEY_VAULT_PORT` | `<vault>.vault.azure.net` |
| Front Door and CDN | `http://127.0.0.1:10004` | `GLOBALSTACK_EDGE_PORT` | The endpoint hostname of the deployed profile |
| App Configuration | `http://127.0.0.1:8483` | `GLOBALSTACK_APP_CONFIGURATION_PORT` | `<store>.azconfig.io` |
| Event Grid | `http://127.0.0.1:6010` | `GLOBALSTACK_EVENT_GRID_PORT` | `<topic>.<region>-1.eventgrid.azure.net` |
| Functions and App Service | `http://127.0.0.1:7071` | `GLOBALSTACK_FUNCTIONS_PORT` | `<app>.azurewebsites.net`, `<app>.scm.azurewebsites.net` |
| AKS Kubernetes API | `http://127.0.0.1:10005` | `GLOBALSTACK_KUBERNETES_PORT` | The cluster FQDN |
| AI Search | `http://127.0.0.1:10006` | `GLOBALSTACK_SEARCH_PORT` | `<service>.search.windows.net` |
| API Management | `http://127.0.0.1:10007` | `GLOBALSTACK_API_MANAGEMENT_PORT` | `<service>.azure-api.net` |
| Cognitive Services | `http://127.0.0.1:10008` | `GLOBALSTACK_COGNITIVE_PORT` | `<name>.openai.azure.com`, `<name>.cognitiveservices.azure.com`, or [a local name](#azure-openai-and-cognitive-services-by-local-address) |
| Local portal | `http://127.0.0.1:10010` | `GLOBALSTACK_PORTAL_PORT` | No |
| Application Insights and Log Analytics | `http://127.0.0.1:10011` | `GLOBALSTACK_APP_INSIGHTS_PORT` | No |
| Entra authority | `http://127.0.0.1:10012` | `GLOBALSTACK_ENTRA_PORT` | No |
| Microsoft Graph | `http://127.0.0.1:10013` | `GLOBALSTACK_GRAPH_PORT` | No |
| Static Web Apps | `http://127.0.0.1:10014` | `GLOBALSTACK_STATIC_WEB_APPS_PORT` | The site hostname, or `<hostname>.localhost` |
| IoT Hub | `http://127.0.0.1:10015` | `GLOBALSTACK_IOTHUB_PORT` | `<hub>.azure-devices.net` |
| Instance metadata (IMDS) | `http://127.0.0.1:10016` | `GLOBALSTACK_IMDS_PORT` | No |
| Databricks workspace | `http://127.0.0.1:10017` | `GLOBALSTACK_DATABRICKS_PORT` | The `workspaceUrl` of the deployed workspace |
| Container Apps ingress | `http://127.0.0.1:10018` | `GLOBALSTACK_CONTAINER_APPS_PORT` | The app's ingress FQDN, `<app>.<resource group>.globalstack.local`. Opened only with Docker workloads. |
| Cosmos DB | `http://127.0.0.1:8081` | `GLOBALSTACK_COSMOS_PORT` | `<account>.documents.azure.com` |
| IoT Hub MQTT | `mqtts://127.0.0.1:8883` | `GLOBALSTACK_IOTHUB_MQTT_PORT` | Not applicable |
| Service Bus and Event Hubs AMQP over TLS | `amqps://127.0.0.1:5671` | `GLOBALSTACK_AMQPS_PORT` | `<namespace>.servicebus.windows.net`, by TLS server name |

Notes:

- Cosmos DB starts only when `GLOBALSTACK_COSMOS_POSTGRES_URL` is set, because items are stored in PostgreSQL.
- IoT Hub MQTT is TLS only. Set `GLOBALSTACK_IOTHUB_MQTT_PORT=off` to disable it. If its port is taken, the emulator logs a message and continues without it.
- The AMQP over TLS listener opens only when the messaging emulators are enabled (`GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` and `GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y`) and the HTTPS listener is on. Each running namespace also has its own loopback AMQP port, listed under `messaging` in the health response. See [Service Bus and Event Hubs messaging](services/README.md#service-bus-and-event-hubs-messaging).
- Setting a port variable to `0` binds a free port. `--random-ports` does this for every port you did not set.
- The grader interface for evaluations is one more listener. It opens only when `GLOBALSTACK_GRADER_PORT` and `GLOBALSTACK_GRADER_TOKEN` are set, binds `GLOBALSTACK_GRADER_HOST` (default `127.0.0.1`, whatever `--host` says), and is not listed in the health response. See [Grader interface](evaluation/grader-interface.md).

## Changing host and ports

```bash
npx globalstack start --port 4780
GLOBALSTACK_BLOB_PORT=11000 GLOBALSTACK_KEY_VAULT_PORT=11003 npx globalstack start
npx globalstack start --random-ports
```

`--host` (or `GLOBALSTACK_HOST`) sets the bind address of every listener. `GLOBALSTACK_ARM_HOST` and `GLOBALSTACK_IMDS_HOST` override it for the management API and the instance metadata service. Bind an address other than loopback only on a network you control. GlobalStack trusts anyone who can reach its ports.

## How `Host` header routing works

Azure gives every data-plane resource its own hostname, for example `mystorage.blob.core.windows.net`. Locally, all storage accounts share one port. GlobalStack reads the `Host` header of each request to find the resource.

To call a data plane:

1. Create the resource through the management API first. A data-plane listener only knows resources that were deployed.
2. Send the request to the local port.
3. Set the `Host` header to the hostname the resource would have in Azure.

With `curl`:

```bash
curl -s "http://127.0.0.1:10003/secrets/demo?api-version=7.4" \
  -H "Host: kv-quickstart01.vault.azure.net" \
  -H "Authorization: Bearer globalstack-local-token"
```

You can also let `curl` do the mapping, which keeps the URL identical to the Azure one apart from the scheme:

```bash
curl -s "http://kv-quickstart01.vault.azure.net:10003/secrets/demo?api-version=7.4" \
  --resolve kv-quickstart01.vault.azure.net:10003:127.0.0.1 \
  -H "Authorization: Bearer globalstack-local-token"
```

If the header is missing or names a resource that does not exist, the listener answers with a not-found error. Key Vault returns `404 VaultNotFound`. Blob storage returns `404 ResourceNotFound` with the message "The storage account host was not found."

Path-style storage URLs such as `http://127.0.0.1:10000/<account>/<container>` are not supported. Use the `Host` header.

Search, IoT Hub, Cognitive Services, Databricks, the Front Door listener and the Kubernetes listener also accept the hostname in `X-Forwarded-Host`, which helps behind a reverse proxy.

### Storage hostnames under a local suffix

A storage account reports its endpoints as Azure does, for example `https://mystorage.blob.core.windows.net/`. A client that follows them without a DNS override would send signed requests to Azure. Two things keep such clients on your machine:

- The blob, queue and table listeners also accept `<account>.<service>.localhost`. The management port accepts the same hostnames and passes them to the storage data plane, so one TLS proxy in front of the management port covers the management API and storage.
- Set `GLOBALSTACK_STORAGE_ENDPOINT_SUFFIX=localhost` and every management API response reports storage endpoints under that name, with the scheme and port the caller used: a caller on `https://localhost:4771` gets `https://mystorage.blob.localhost:4771/`. Any DNS name works as the suffix; a name outside `localhost` must also be listed in `GLOBALSTACK_ALLOWED_HOSTS`.

Terraform `azurerm` always gets these endpoints, with `localhost` when no suffix is set, because it signs data-plane requests to whatever endpoints the account reports. The cloud metadata document at `/metadata/endpoints` reports the same suffix in `suffixes.storage` to every caller.

Limits:

- The client must resolve `<account>.<service>.localhost` to loopback. systemd-resolved does. Where the resolver does not, add the names to the hosts file or use a suffix your DNS serves with a wildcard record.
- A TLS proxy certificate needs `*.blob.localhost`, `*.queue.localhost` and `*.table.localhost` as subject alternative names next to `localhost`, and `*.vault.localhost` for Key Vault.
- The management port and the Key Vault port also answer for `<vault>.vault.localhost`. Terraform azurerm is given that host as the `vaultUri`; direct responses use that local host. Through the HTTPS proxy, vault identifiers retain the original Azure hostname so a client can follow them through the same proxy.
- File, Data Lake and static website endpoints move to the suffix too, and requests to them get `404 ResourceNotFound`, because those services have no local listener.

### Azure OpenAI and Cognitive Services by local address

Tools that take only a URL and an API key can use the Cognitive Services port directly, over plain HTTP:

- `http://<account>.openai.localhost:10008` reaches an Azure OpenAI account. `http://<account>.cognitiveservices.localhost:10008` reaches an account of any other kind, such as Content Safety or Language. `<account>` is the custom subdomain of the account, or its name when it has none. A `PUT` that names a `customSubDomainName` of another account, of any kind and in any letter case, gets `409 Conflict`; deleting that account frees the name. An account created without one is never refused, so accounts of the same name in different resource groups can share an address. Then the first registered one answers until it is deleted.
- `http://127.0.0.1:10008`, `http://[::1]:10008` and `http://localhost:10008` reach the account when exactly one is registered, of any kind. With none or several the answer is `404 ResourceNotFound`, and the message names the forms above.

Keys, tokens and `publicNetworkAccess` are checked as under the Azure hostname. The management API still reports the Azure hostname as the endpoint of the account. The client must resolve names under `.localhost` to loopback, and `[::1]` needs a listener bound to that address.

### SDK clients

Most Azure SDK clients build the `Host` header from the endpoint URL, and many refuse plain HTTP. Three approaches work:

- Start GlobalStack with its proxy for Azure hostnames and give the client `HTTPS_PROXY` and the local certificate. The client then uses the Azure URLs unchanged. `GLOBALSTACK_AZURE_PROXY=strict` makes the proxy refuse every host it does not answer for. This also works from another container; see [Clients in another container](evaluation/container-networking.md).
- Put a TLS proxy in front of the local port and resolve the Azure hostname to it. The [IaC runners](iac/README.md) do this inside their containers.
- Use a custom HTTP transport or pipeline policy in the SDK that sends requests to the local port and sets the `Host` header.

## Which hostnames are accepted

Every listener checks the `Host` header before it does anything else, to stop DNS rebinding from a browser. It accepts:

- `localhost` and names under `.localhost`
- IP addresses
- Azure service hostnames, for example names under `azure.com`, `azure.net`, `windows.net`, `azconfig.io`, `azurecr.io`, `azurewebsites.net`, `azure-api.net`, `azure-devices.net`, `azurefd.net`, `azureedge.net` and `azuredatabricks.net`
- names listed in `GLOBALSTACK_ALLOWED_HOSTS`
- the address the listener is configured to bind
- on the Entra and Graph listeners, the host of `GLOBALSTACK_ENTRA_PUBLIC_URL` and `GLOBALSTACK_GRAPH_PUBLIC_URL`
- on the instance metadata listener, `host.docker.internal`, the name virtual machine containers use

Any other name gets `403 HostNotAllowed`. This affects you when you reach the emulator under a name of your own, such as a Compose service name:

```bash
GLOBALSTACK_ALLOWED_HOSTS=globalstack-azure,emulator.internal npx globalstack start
```

Entries are comma-separated. `*.example.test` matches a suffix and `*` accepts any name.

Browser pages that call the emulator from an origin outside loopback must be listed in `GLOBALSTACK_ALLOWED_ORIGINS`, or they get `403 OriginNotAllowed`.

This check runs before an API Management `cors` policy. A page on loopback, such as `http://localhost:5173`, reaches the policy directly. Any other origin must also be listed in `GLOBALSTACK_ALLOWED_ORIGINS`, whatever the policy allows.

## Authentication on data planes

Authentication differs by service. It follows what each Azure service uses.

| Data plane | What to send |
|---|---|
| Key Vault | `Authorization: Bearer globalstack-local-token` |
| Blob storage | Shared Key signature with an account key, a shared access signature, or nothing for public containers |
| Queue and Table storage | Shared Key signature with an account key |
| Static Web Apps deployment | The deployment token from `listSecrets` |

For storage, read the account key from the management API and sign requests the same way you would for Azure:

```bash
curl -s -X POST "http://127.0.0.1:4770/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-quickstart/providers/Microsoft.Storage/storageAccounts/stquickstart01/listKeys?api-version=2023-01-01" \
  -H "Authorization: Bearer globalstack-local-token"
```

The local bearer token is not accepted by the storage listeners. Bearer tokens work there only when you configure a token trust file (see [Configuration](configuration.md#token-trust-files)).
With Shared Key, listing containers, creating a container, and uploading, downloading, listing and deleting blobs work.

### Public containers and shared access signatures

Blob storage answers unsigned `GET` and `HEAD` requests when the account has `allowBlobPublicAccess: true` and the container has `publicAccess` set to `Blob` (its blobs) or `Container` (its blobs, the listing and the container properties). Switching either off works on the next request. Other unsigned requests get `401 NoAuthenticationInformation`. `PUT` requests and the list of containers get `404 ResourceNotFound`.

List Containers and Get Container Properties report the level of a container as `PublicAccess` and `x-ms-blob-public-access`, and leave it out for a private one. With `allowBlobPublicAccess: false` they still report the level stored on the container.

Blob storage accepts a service SAS for a blob (`sr=b`) or a container (`sr=c`) and an account SAS. Sign it with `key1`, or ask the management API for one with `ListServiceSas` or `ListAccountSas`. The signature, the time window, the permissions, the resource types, the protocol (`spr`) and the address (`sip`) are checked. A token with `spr=https` works only on the HTTPS listener. With `allowSharedKeyAccess: false` every SAS is refused.

These get `501 NotImplemented` instead of being ignored:

- user delegation SAS, encryption scopes, snapshots, versions, directories and any query parameter that is not known
- replacing a blob with the create permission (`c`) and without write (`w`); creating one works
- operations on the container itself with a container SAS, except listing; use an account SAS for them
- `keyToSign: key2` and `signedIdentifier` in the two management operations

Stored access policies are not kept, so a SAS that names one with `si` gets `403 AuthenticationFailed`.

Authentication for the other data planes is described in [Services](services/README.md) only where it was verified. For the rest, treat it as not yet verified and check the service's entry in [service scope](SERVICE-SCOPE.md).

## Inspection routes

Paths below `/_globalstack/` are local routes that Azure does not have. Some data-plane listeners have one that shows what they hold, such as the events published to an Event Grid topic. With [role checks](evaluation/role-checks.md) or the [grader interface](evaluation/grader-interface.md#what-changes-on-the-agent-facing-listeners) on, all of them need the token of the administrator or the grader, except the four in the table below, the [trust document](services/README.md#virtual-machines-and-instance-metadata) of the metadata endpoint and the [deployment of a static web app](services/README.md#static-web-apps), which needs the token of the site:

```bash
curl -H "Authorization: Bearer $GLOBALSTACK_AZURE_ACCESS_TOKEN" http://127.0.0.1:6010/_globalstack/event-grid/topics/orders/events
```

With only the grader interface on, use `$GLOBALSTACK_GRADER_TOKEN` here. With role checks on, the Key Vault routes answer nobody. The REST surface for the built-in events of an IoT hub is such a path too, so an agent that is evaluated cannot read them there.

The management API has four routes of its own. None of them needs a token.

| Route | Returns |
|---|---|
| `/_globalstack/health` | Status, version and open endpoints. With role checks or the grader interface on, the messaging namespaces are in the answer to the administrator or the grader only. `503` with `status: starting` until every listener is open |
| `/_globalstack/capabilities` | The capability registry |
| `/_globalstack/coverage` | Support state per capability |
| `/_globalstack/tls/certificate` | The public certificate of the HTTPS listener as PEM, for clients that must trust it. Never the key. `404 TlsNotEnabled` when the listener is off, `503 Starting` while the emulator starts. |

`/_globalstack/check` returns the security findings that [`globalstack check`](ci/github-actions.md#fail-the-job-on-a-security-finding) prints. It needs a token like any management request. `/_globalstack/calls` returns the recorded calls between resources and requires the local access token; see [Recorded calls](services/README.md#recorded-calls).

`/_globalstack/state` exports, imports and resets state and requires the local access token; see [State format](state.md). `/_globalstack/snapshots`, `/_globalstack/preflight` and `/_globalstack/policy/report` serve the commands `globalstack snapshot`, `preflight` and `policy report`, with the same token. The portal's `/api/state`, `/api/stream`, `/api/resource` and `/api/check` return resources, recorded flows and security findings. When the [grader interface](evaluation/grader-interface.md) is enabled, all these routes answer `403` unless `GLOBALSTACK_ALLOW_AGENT_ADMIN=1`, which does not open snapshots and preflight, and the `/grader/v1/` routes exist only on the grader listener.
