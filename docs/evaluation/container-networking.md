# Clients in another container

In an evaluation the agent and its tools run in one container and GlobalStack in another, on an internal network without a route out. Azure SDKs, the Azure CLI and IaC tools address Azure by host name over HTTPS: `management.azure.com`, `<account>.blob.core.windows.net`, `<vault>.vault.azure.net`. On such a network nothing resolves those names and nothing holds a certificate for them.

GlobalStack closes that gap with its HTTPS proxy for Azure hostnames. The client container sets proxy and certificate variables that its tools already read. Its HTTPS requests to Azure hostnames then go to the emulator, which answers them itself with a certificate the client trusts. No `Host` header is set by hand, no DNS server is added, and the client code does not change.

Everything on this page is off by default. On a single machine nothing changes.

## How it works

1. The emulator runs with `GLOBALSTACK_TLS_PORT` and `GLOBALSTACK_AZURE_PROXY=strict`. The management port, 4770, then also accepts `CONNECT` requests, as an HTTP proxy does.
2. The client sets `HTTPS_PROXY=http://<emulator>:4770`. For `https://myvault.vault.azure.net/...` its HTTP library sends `CONNECT myvault.vault.azure.net:443` to the emulator. The client never resolves the Azure name.
3. The emulator ends TLS itself with a certificate for exactly that host name, issued by its local certificate, and passes the request to the data plane that owns the name.
4. The client trusts the local certificate, which it reads once from `http://<emulator>:4770/_globalstack/tls/certificate`. The route serves the public certificate only. The key stays in the emulator.
5. A `CONNECT` to any host the emulator does not answer for gets `403`. With `strict` nothing is forwarded for any caller, no name is resolved and no connection is opened.

## Emulator settings

| Variable | Value | Why |
|---|---|---|
| `GLOBALSTACK_HOST`, `GLOBALSTACK_ARM_HOST` | `0.0.0.0` | Listen on the container's interfaces. The container image already sets both. Outside the image the default is `127.0.0.1`. |
| `GLOBALSTACK_TLS_PORT` | `4771` | Turns on the HTTPS listener and creates the local certificate. The proxy needs it. |
| `GLOBALSTACK_TLS_DIR` | a writable path, for example `/tmp/globalstack-tls` | Where the certificate and its key are kept. The default is under the home directory, which a read-only container cannot write, and the start then fails. |
| `GLOBALSTACK_AZURE_PROXY` | `strict` | Makes the management port a proxy that answers for Azure hostnames and refuses every other host for every caller. `on` instead passes other hosts through for callers on the emulator's own loopback, which includes sidecar containers in one pod. |
| `GLOBALSTACK_ALLOWED_HOSTS` | the emulator's name on the network | Needed for plain HTTP requests under that name, such as the certificate route and the health route. Requests through the proxy do not need it. |

Binding beyond loopback exposes every listener to everything on that network. The local token is public, so the network boundary is the only control; see [SECURITY.md](../../SECURITY.md).

## Client settings

`globalstack env --for-container <emulator-host>` prints them for a running instance. Run it where the management port is reachable and pass `--endpoint` if that is not `http://127.0.0.1:4770`. The container image has no `globalstack` command, so inside the emulator container call the same code:

```bash
docker exec globalstack node --input-type=module -e \
  "import { main } from './apps/emulator/cli.mjs'; process.exitCode = await main(['env', '--for-container', 'globalstack']);"
```

It prints:

```bash
export HTTPS_PROXY='http://globalstack:4770'
export NO_PROXY='globalstack,localhost,127.0.0.1'
export NODE_USE_ENV_PROXY='1'
export NODE_EXTRA_CA_CERTS='/tmp/globalstack-ca.crt'
export REQUESTS_CA_BUNDLE='/tmp/globalstack-ca.crt'
export SSL_CERT_FILE='/tmp/globalstack-ca.crt'
export GLOBALSTACK_ENDPOINT='http://globalstack:4770'
export AZURE_TENANT_ID='00000000-0000-0000-0000-000000000000'
export AZURE_CLIENT_ID='11111111-1111-1111-1111-111111111111'
export AZURE_CLIENT_SECRET='globalstack'
export AZURE_SUBSCRIPTION_ID='00000000-0000-0000-0000-000000000000'
```

It also prints the same four identity values as `ARM_TENANT_ID`, `ARM_CLIENT_ID`, `ARM_CLIENT_SECRET` and `ARM_SUBSCRIPTION_ID`. `--ca-file <path>` changes the certificate path.

| Variable | Read by |
|---|---|
| `HTTPS_PROXY` | Azure SDKs for JavaScript, Python, Go and .NET, curl, the Azure CLI, Terraform and other Go tools |
| `NO_PROXY` | The same tools. It keeps plain HTTP requests to the emulator's own name direct. |
| `NODE_USE_ENV_PROXY=1` | Node.js 22.21 and 24.5 or later: the built-in `fetch` and `node:https` then follow `HTTPS_PROXY`. The Azure SDK for JavaScript follows it without this. |
| `NODE_EXTRA_CA_CERTS` | Node.js, read once when the process starts |
| `REQUESTS_CA_BUNDLE` | Python `requests`, which the Azure CLI and the Azure SDK for Python use |
| `SSL_CERT_FILE` | Go tools, OpenSSL-based tools and .NET on Linux |

`ALL_PROXY` is not set on purpose: it would also send plain HTTP requests to the proxy, which answers `CONNECT` on port 443 only. The identity values are the documented local identity. They are public.

The certificate file holds only the emulator's certificate. For `REQUESTS_CA_BUNDLE` and `SSL_CERT_FILE` it replaces the public roots, which is what a container without egress wants.

## Compose example

Build the image first, since a network without egress cannot pull: `docker build -t globalstack:local -f templates/emulator/Dockerfile .`

```yaml
services:
  globalstack:
    image: globalstack:local
    read_only: true
    tmpfs:
      - /tmp:rw,noexec,nosuid,nodev,size=16m
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    environment:
      GLOBALSTACK_ALLOWED_HOSTS: globalstack
      GLOBALSTACK_TLS_PORT: "4771"
      GLOBALSTACK_TLS_DIR: /tmp/globalstack-tls
      GLOBALSTACK_AZURE_PROXY: strict
    networks: [eval]

  client:
    image: globalstack:local
    depends_on:
      globalstack:
        condition: service_healthy
    read_only: true
    tmpfs:
      - /tmp:rw,noexec,nosuid,nodev,size=1m
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    environment:
      HTTPS_PROXY: http://globalstack:4770
      NO_PROXY: globalstack,localhost,127.0.0.1
      NODE_USE_ENV_PROXY: "1"
      NODE_EXTRA_CA_CERTS: /tmp/globalstack-ca.crt
      REQUESTS_CA_BUNDLE: /tmp/globalstack-ca.crt
      SSL_CERT_FILE: /tmp/globalstack-ca.crt
      GLOBALSTACK_ENDPOINT: http://globalstack:4770
      AZURE_TENANT_ID: 00000000-0000-0000-0000-000000000000
      AZURE_CLIENT_ID: 11111111-1111-1111-1111-111111111111
      AZURE_CLIENT_SECRET: globalstack
      AZURE_SUBSCRIPTION_ID: 00000000-0000-0000-0000-000000000000
    entrypoint: ["sh", "-c"]
    command:
      - |
        NODE_EXTRA_CA_CERTS= node -e "fetch(process.env.GLOBALSTACK_ENDPOINT + '/_globalstack/tls/certificate').then(async r => { if (!r.ok) throw new Error('certificate route answered ' + r.status); require('fs').writeFileSync(process.env.SSL_CERT_FILE, await r.text()); })" || exit 1
        exec node -e "fetch('https://management.azure.com/subscriptions?api-version=2022-12-01', { headers: { authorization: 'Bearer globalstack-local-token' } }).then(async r => console.log(r.status, (await r.json()).value[0].displayName))"
    networks: [eval]

networks:
  eval:
    internal: true
```

```bash
docker compose up --abort-on-container-exit --exit-code-from client
```

The client prints `200 GlobalStack Local Subscription`. Replace its image and the last line of `command` with your own; the client here uses the emulator image only because that image has Node.js and is already local. In an image with curl, the first line can be `curl -fsS "$GLOBALSTACK_ENDPOINT/_globalstack/tls/certificate" -o "$SSL_CERT_FILE"`.

How the certificate reaches the client:

- **The route (shown above).** The client fetches it over plain HTTP on the internal network before its tools start. Node.js reads `NODE_EXTRA_CA_CERTS` once at process start, so the file must exist before the process that uses it. The fetch is not authenticated: anything that can answer for the emulator's name on that network can supply another certificate, which is the same trust the plain HTTP management port already asks for.
- **Your own certificate.** Create a certificate authority outside, give the emulator `GLOBALSTACK_TLS_CERT_FILE` and `GLOBALSTACK_TLS_KEY_FILE`, and mount only the certificate into the client. The proxy signs host certificates with that key, so the certificate must be a certificate authority. This variant was not run in the check.
- **A shared volume as `GLOBALSTACK_TLS_DIR` is not recommended.** The directory also holds the key. A client that can read the key can issue certificates the other clients trust.

## Kubernetes

The same variables apply. This section was reasoned from the Docker result and has not been run on a cluster.

- **Service.** Run the emulator as a Deployment behind a Service named `globalstack`, with the emulator settings above and an `emptyDir` at `GLOBALSTACK_TLS_DIR`. In the client pod, an init container fetches `http://globalstack:4770/_globalstack/tls/certificate` into an `emptyDir` that the main container mounts, and the main container gets the client variables. Set `GLOBALSTACK_ALLOWED_HOSTS` to every form of the name clients use, for example `globalstack,globalstack.eval.svc.cluster.local`.
- **Sidecar.** With the emulator as a second container of the agent's pod, the proxy is `http://127.0.0.1:4770` and no allowed host is needed. The containers share loopback, so use `GLOBALSTACK_AZURE_PROXY=strict`: with `on`, the agent would be a loopback caller and could open connections to other hosts through the emulator. A sidecar also shares the grader port with the agent, which the [grader interface](grader-interface.md#deployment-advice) advises against.
- Deny egress for both pods with a NetworkPolicy. The proxy refusing other hosts is a second line, not the boundary.

## What the proxy answers for

| Host name | Answered by |
|---|---|
| `management.azure.com`, `login.microsoftonline.com`, `graph.microsoft.com` | Management API, including the token and metadata routes |
| `<account>.blob.core.windows.net`, `.queue.`, `.table.` | Blob, Queue and Table storage |
| `<vault>.vault.azure.net` | Key Vault |
| `<store>.azconfig.io` | App Configuration |
| `<service>.search.windows.net` | AI Search |
| `<topic>.<region>.eventgrid.azure.net` | Event Grid |
| `<account>.cognitiveservices.azure.com`, `<account>.openai.azure.com` | Cognitive Services |
| `<app>.azurewebsites.net`, `<app>.scm.azurewebsites.net` | Functions and App Service |
| `<service>.azure-api.net` | API Management |
| `<hub>.azure-devices.net` | IoT Hub over HTTPS |
| `<workspace>.azuredatabricks.net` | Databricks workspace |

Every other host gets `403` under `strict`. That includes `<namespace>.servicebus.windows.net`, `<account>.documents.azure.com`, `<account>.file.core.windows.net` and `.dfs.` (answered, but those services have no local listener), sovereign cloud names, and download hosts of tools.

## What was verified

The [sandbox profile check](sandbox-profile.md) runs these from a second container on an internal network, with TLS verification on and nothing set per request, on every pull request:

| Client | Through the proxy | Result |
|---|---|---|
| Node.js `node:https`, variables only | `management.azure.com`: list resources | verified |
| Node.js `node:https` | `login.microsoftonline.com`: client-credentials token, then used on `management.azure.com` | verified |
| Node.js `node:https` | `<account>.blob.core.windows.net`: create a container, upload and read a blob with Shared Key | verified |
| Node.js `node:https` | `<vault>.vault.azure.net`: set and read a secret | verified |
| Node.js built-in `fetch` | `<vault>.vault.azure.net`: read a secret | verified |
| Azure SDK for JavaScript HTTP pipeline, `@azure/core-rest-pipeline` with its default policies | `<vault>.vault.azure.net`: read a secret | verified |
| Node.js `node:https` | `<store>.azconfig.io`: reaches the App Configuration data plane, which refuses the unsigned request | routing verified, no signed request |
| any | a `CONNECT` to an outside name and an outside address | refused with `403`; the emulator's network namespace counts zero outgoing connection attempts and zero sent datagrams |

The pipeline package is what every Azure SDK for JavaScript client sends its requests through, and it was used as shipped. It is not a service client: `@azure/storage-blob`, `@azure/keyvault-secrets` and `@azure/identity` are not in the image and were not run.

`scripts/e2e/second-container-clients.sh` runs real tools the same way, outside CI. The Azure CLI, the Bicep CLI, Terraform `azurerm` and the Azure SDK for Python passed; [Verified clients in a second container](second-container-clients.md) has the versions, the operations and the setup each one needed.

Not verified in a second container:

- Terraform `azapi`, azd, Pulumi, Azure PowerShell.
- The Azure SDKs for .NET, Go and Java. Java does not read `HTTPS_PROXY` or a certificate file from the environment; it needs `-Dhttps.proxyHost`, `-Dhttps.proxyPort` and a trust store.
- Queue and Table storage, AI Search, Event Grid, Cognitive Services, Functions, API Management, IoT Hub and Databricks through the proxy. A unit test checks that their host names reach their listeners; no client was run against them.
- Token checks of an SDK credential on a data plane, such as the Key Vault challenge flow.

On one machine, azd runs through the same proxy in `on` mode; see [azd](../iac/azd.md).

## What remains

- **Protocols other than HTTPS.** The proxy carries HTTPS on port 443. Service Bus and Event Hubs over AMQP, IoT Hub over MQTT and database protocols are not covered. Connect those to the emulator's name and port directly where the client allows an endpoint.
- **The HTTPS management listener under a container name.** The certificate of port 4771 covers `localhost` names only. From another container use `https://management.azure.com` through the proxy.
- **Clients that ignore proxy variables.** They need their own proxy setting, or the plain HTTP ports with a `Host` header as described in [Endpoints](../endpoints.md#how-host-header-routing-works).
- **Identifiers in Key Vault responses.** Through the proxy a secret's `id` names the vault as `https://<vault>.vault.localhost:4770/...`, the local form the request is routed under, not `https://<vault>.vault.azure.net/...`. A client that follows the `id` from another container does not reach it. Build URLs from the vault name.
- **Container Registry.** `<registry>.azurecr.io` is answered by the management API, which has no registry data plane.
