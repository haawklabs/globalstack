# Troubleshooting

Each entry gives the symptom, the cause and the fix.

## Start with `globalstack doctor`

```bash
npx globalstack doctor
```

The command checks the local setup and prints a fix for anything that needs attention:

| Check | What it looks at |
|---|---|
| Node.js version | The version this command runs on, against the minimum the package needs. |
| Running emulator | Whether an instance answers on the management port, and whether its version matches this command. |
| Listener ports | Every configured port, when no instance is running. A busy port is named with the variable that moves it. |
| Docker daemon, Docker workloads, Runner images | Whether Docker answers, whether `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS` agrees with that, and whether runner images are present. |
| Subscription and identity variables | `ARM_*` and `AZURE_*` variables that hold something other than the local identity. The variable is named; its value is never printed. |
| Bind address and allowed hosts | Whether the management API is bound beyond loopback. |
| Local certificate | Whether the HTTPS certificate exists and is still usable. |
| Terraform and OpenTofu, Azure CLI active cloud, Pulumi | Whether each tool, as configured in this shell, would talk to GlobalStack or to Azure. |

`ok` and `skip` need nothing. `WARN` is something to look at; `FAIL` stops GlobalStack from working and sets the exit code to 1. `--json` prints every check with `id`, `status`, `detail`, `fix` and `docs`, and `--endpoint <url>` checks an instance on another port.

## Look up an error code

`globalstack explain` prints the cause and the fix of an Azure error. It takes a code or a pasted error, also from standard input, and works for errors from real Azure too. It needs no running emulator.

```bash
npx globalstack explain ResourceNotFound
az deployment group create -g my-rg -f main.bicep 2>&1 | npx globalstack explain
```

When errors are nested, as in `DeploymentFailed`, it explains the innermost code it knows. When a text holds several errors, it prints each known one once. It names a code that is not in the catalog, and exits with 1 when it knows none. "Not confirmed" marks a code that neither a Microsoft page nor a recorded Azure answer shows.

The emulator points to the same text. An error answer of the management API and of the storage, Key Vault, App Configuration, Event Grid, AI Search, Azure AI services and Cosmos DB listeners has the header `x-globalstack-explain` with the address of a page in the [portal](endpoints.md) when the code is in the catalog. The body and the other headers do not change. The portal lists every code at `http://127.0.0.1:10010/explain`. A deployment that fails while it is polled answers `200` with the error in the body, so it has no such header; paste the body into the command.

The header and the portal page are off when the [grader interface](evaluation/grader-interface.md) or an [evaluation profile](evaluation/evaluation-profiles.md) is on.

## `401 InvalidAuthenticationToken` from the management API

```json
{ "error": { "code": "InvalidAuthenticationToken", "message": "Authentication failed. The Authorization header is missing or invalid." } }
```

The request has no bearer token, or a token the emulator does not know. Send the fixed local token:

```bash
curl -s "http://127.0.0.1:4770/subscriptions/00000000-0000-0000-0000-000000000000/resourcegroups?api-version=2021-04-01" \
  -H "Authorization: Bearer globalstack-local-token"
```

`globalstack-local-token` is a public fixed value, not a secret. A token from `az account get-access-token` or any other real Azure token is rejected. See [Getting started](getting-started.md#the-local-token-and-identity).

Only the health, capabilities, coverage, token and discovery routes work without a token.

## `403 AuthorizationFailed` with `GlobalStackSubscriptionMismatch`

The URL names a subscription other than the local one. Use `00000000-0000-0000-0000-000000000000`, or set `GLOBALSTACK_AZURE_SUBSCRIPTION_ID` before you start the emulator.

If the emulator reports a subscription ID you did not expect, check your shell for `ARM_SUBSCRIPTION_ID` or `AZURE_SUBSCRIPTION_ID`. The emulator uses them when `GLOBALSTACK_AZURE_SUBSCRIPTION_ID` is not set. The same applies to the tenant ID, client ID and client secret.

## `Unable to start GlobalStack: port ... is already in use`

```text
Unable to start GlobalStack: port 4770 on 127.0.0.1 (Management API) is already in use.
Set GLOBALSTACK_ARM_PORT to another port, or pass --port <n>. Use --random-ports to bind free ports for every listener.
```

Another process holds the port, often a second GlobalStack instance or Azurite on 10000 to 10002.

```bash
npx globalstack status                 # is another instance running?
npx globalstack start --port 4780      # move the management API
GLOBALSTACK_BLOB_PORT=11000 npx globalstack start
npx globalstack start --random-ports   # let the system pick every port
```

The message names the variable for the port that failed. All ports are in [Endpoints](endpoints.md). After moving the management API, pass `--endpoint http://127.0.0.1:4780` to `status` and `env`.

With `npm start` or `npm run hybrid:emulator` the same condition shows as a Node.js `EADDRINUSE` error without the hint.

A line such as `IoT Hub MQTT endpoint not started: listen EADDRINUSE ... 8883` is a warning. The emulator keeps running without MQTT. Set `GLOBALSTACK_IOTHUB_MQTT_PORT` to another port, or to `off` to silence it.

For the runners, the host port is `GLOBALSTACK_ARM_HOST_PORT`. Set it to `0` to use a free port.

## Data-plane request returns "host was not found"

Examples: Key Vault `404 VaultNotFound` ("The Key Vault host was not found."), Blob storage `404 ResourceNotFound` ("The storage account host was not found.").

Data-plane listeners find the resource from the `Host` header. A Key Vault message of the form "The vault 'name' was not found" means the header was understood but no such vault is deployed. Check three things:

1. The resource was created through the management API in this run of the emulator. State is lost on restart.
2. The request went to the right local port.
3. The `Host` header is the Azure hostname of the resource:

```bash
curl -s "http://127.0.0.1:10003/secrets/demo?api-version=7.4" \
  -H "Host: kv-quickstart01.vault.azure.net" \
  -H "Authorization: Bearer globalstack-local-token"
```

Path-style storage URLs (`http://127.0.0.1:10000/<account>/...`) do not work. See [Endpoints](endpoints.md#how-host-header-routing-works).

## `403 HostNotAllowed`

You reached the emulator under a hostname it does not accept, for example a Compose service name or a custom DNS name. List the name when you start the emulator:

```bash
GLOBALSTACK_ALLOWED_HOSTS=globalstack-azure,emulator.internal npx globalstack start
```

Loopback names, IP addresses and Azure service hostnames need no entry. A browser page on another origin that gets `403 OriginNotAllowed` needs an entry in `GLOBALSTACK_ALLOWED_ORIGINS`.

## Connection refused on a data-plane port

- You started `npm start`. It serves the management API only. Use `npx globalstack start`.
- You run the container and published only port 4770. Add `-p 127.0.0.1:<port>:<port>` for each data plane you need.
- Port 8081 (Cosmos DB) opens only when `GLOBALSTACK_COSMOS_POSTGRES_URL` is set.

## Blob storage returns `401`, `403` or `501`

| Response | Cause |
|---|---|
| `401 InvalidAuthenticationInfo` with a bearer token | The storage listeners do not accept `globalstack-local-token`. Sign the request with Shared Key and an account key from `listKeys`. |
| `403 AuthenticationFailed` | The Shared Key signature does not match, or the SAS is expired or malformed; `AuthenticationErrorDetail` says which. For Shared Key, check that the signed resource path starts with `/<account>` and that you used a key of this account. Start the emulator with `DEBUG=1` to log details of the mismatch. |
| `401 NoAuthenticationInformation` | The request had no `Authorization` header and no `sig`, and the container is not public, or the account has `allowBlobPublicAccess: false`. |
| `403 AuthorizationSourceIPMismatch` | The SAS has a `sip` range and the request came from another address. The message names the address the emulator saw. |
| `403 AuthorizationProtocolMismatch` | The SAS has `spr=https` and the request came over HTTP. Use the HTTPS listener, or sign with `spr=https,http`. |
| `501 NotImplemented` with a SAS | The SAS uses something that is not supported. The message names it. See [Endpoints](endpoints.md#public-containers-and-shared-access-signatures). |

## `501 GlobalStackResourceTypeNotEmulated`

The template or request uses a resource type GlobalStack does not emulate. It refuses instead of pretending. Check [Services](services/README.md) and [service scope](SERVICE-SCOPE.md) for the supported types. For a deployment, the failing type is in the error message; remove that resource or put it behind a condition for local runs. A direct request under a resource group, or a template, with an unknown provider namespace outside `Microsoft.` answers `404 InvalidResourceNamespace`.

## Terraform or OpenTofu: provider errors

- **`azurerm` resources fail.** Check the HTTPS listener, `ARM_METADATA_HOSTNAME` and certificate trust against the [Terraform setup](iac/terraform.md#azurerm). Terraform works with both providers. OpenTofu has been tested with AzAPI. OpenTofu with `azurerm` remains untested.
- **TLS or "https required" errors on the host.** AzAPI needs an HTTPS management endpoint. Use the runner, which provides a TLS proxy. See [Terraform](iac/terraform.md).
- **Undeclared variable error in the runner.** Declare `subscription_id`, `location`, `resource_group_name` and `storage_account_name` in `lib/variables.tf`.
- **`fmt -check` fails in the `build` stage.** Run `terraform fmt` or `tofu fmt` on your files.

## Azure CLI asks you to log in

For ordinary commands, start GlobalStack with `--tls`. Run `eval "$(npx globalstack env --tool az)"` in the shell where you use the [Azure CLI](iac/azure-cli.md). This registers the local cloud and signs you in. For `az rest` without login, pass the local token and `--skip-authorization-header`.

## Runner prints tool versions and exits without deploying

You started the runner with `docker compose up` directly. The default `PIPELINE_STAGE_SCOPE` is `local-only`, which only checks the image. Use `npm run smoke:platform-runners -- --platform=<platform>`, or set `PIPELINE_STAGE_SCOPE=full`.

## Runner fails in `build`, `lint` or `unit-tests`

Read `dist/platform-images/<platform>/reports/stage-<stage>.json`. Common causes:

| Message | Fix |
|---|---|
| `missing lib/main.bicep`, `missing lib/parameters.json` | Follow the layout on the tool page. |
| `missing globalstack ARM contract files` | Add `globalstack/azuredeploy.json` and `globalstack/azuredeploy.parameters.json`. Copy them from the rendered sample. |
| `resourceGroupName must start with rg-` | Rename the group in the parameters file. |
| `location parameter must match AZURE_LOCATION when provided` | Use `eastus` or set `AZURE_LOCATION`. |
| `Task path does not exist` | `LOCAL_TASK_PATH` must be an absolute path that exists on the host. |

## Runner: container name already in use

The emulator container of a runner has a fixed name, `globalstack-<platform>-azure`, and the Compose file under `templates/` uses `globalstack-azure`. A second checkout, or a run that was interrupted, collides with it. Remove the old container:

```bash
docker rm -f globalstack-azure-bicep-azure
```

Run one instance of a platform at a time per Docker host.

## Runner: images changed under me

`npm run build:images` always writes the tags `ghcr.io/haawklabs/globalstack/azure-emulator:local` and `globalstack/<platform>:local`. A build in another checkout replaces them. Set `GLOBALSTACK_IMAGE_BUILD_STRATEGY=reuse` to make a run fail instead of rebuilding, and rebuild from the checkout you are testing.

## Docker workloads are disabled

Messages such as "Docker workloads are disabled; set GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1" mean a feature wanted to start a container: a local AKS cluster, a container group, a Linux virtual machine, or a Function App, Container App or web app that names a container image. Without the setting, these resources exist as records only.

Access to the Docker socket is equal to root on the host. Enable it only on a trusted, disposable machine.

Process on the host:

```bash
GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1 npx globalstack start
```

Compose: the default file mounts no Docker socket. Add the override file and the group ID that owns the socket:

```bash
cd templates
GLOBALSTACK_DOCKER_GID="$(stat -c %g /var/run/docker.sock)" docker compose \
  -f docker-compose.globalstack-azure.yml \
  -f docker-compose.globalstack-azure.docker-workloads.yml up -d
```

The group ID is needed because the image runs as a non-root user. Without `GLOBALSTACK_DOCKER_GID`, Compose stops with a message that asks for it. `stat -c` is the Linux form; on macOS with Docker Desktop this path is not yet verified.

## Not enough free disk to start a container

A message such as "Not enough free disk to start a container: 1.4 GiB free, 2.0 GiB required" in the emulator's error output means a Function App, Container App, web app or other workload was not started because the disk is nearly full. The app keeps answering 503. Free some space (`docker image prune` removes unused images), or lower the floor with `GLOBALSTACK_MIN_FREE_DISK_GIB` (default `2`, `0` turns the check off), then deploy the resource again.

## Native Functions host cannot start: extension bundle is not in the image

A native Functions worker has no internet access, so the host cannot download an extension bundle. The `extensionBundle.version` range in `host.json` must include a bundle that the image already contains. The message lists the versions in the image. To see them yourself:

```bash
docker run --rm --entrypoint ls <your-functions-image> /FuncExtensionBundles/Microsoft.Azure.Functions.ExtensionBundle
```

A refreshed `mcr.microsoft.com/azure-functions` base image can carry a newer bundle, so a pinned range such as `[4.41.1, 4.41.2)` needs updating with it. A range such as `[4.*, 5.0.0)` accepts any 4.x bundle.

## Microsoft license terms are not accepted

An error with code `GlobalStackMicrosoftEulaNotAccepted`, or a SQL Server, Service Bus emulator or Event Hubs emulator container that exits at once, means the Microsoft license terms for that image were not accepted. Read the terms the message links to, then set:

```bash
export GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y
```

The manual `Scenario regression` workflow has an input for the same purpose. See [Configuration](configuration.md#microsoft-license-terms).

## The state directory is not writable

The Compose files mount `./volume` at `/var/lib/globalstack` and keep state in `/var/lib/globalstack/state`. The emulator stops at start with `The state directory ... is not writable (EACCES)` when the user it runs as cannot write there. Two things cause it.

The directory belongs to another user. The container runs as user 1000 unless you say otherwise. Run it as the owner of `./volume`:

```bash
GLOBALSTACK_UID=$(id -u) GLOBALSTACK_GID=$(id -g) docker compose -f templates/docker-compose.globalstack-azure.yml up -d globalstack-azure
```

The directory did not exist, so Docker created it as root, and you cannot delete it without `sudo`. Create it yourself before the first `up`:

```bash
mkdir -p templates/volume
```

The root filesystem of the container is read-only, so the state directory has to be on a mounted volume. To run without persistence, remove `GLOBALSTACK_STATE_DIR` from the Compose file.

## Container exits or is unhealthy with the hardened Compose file

The Compose service runs with a read-only root filesystem, no added capabilities and a `tmpfs` at `/tmp`. If you add a feature that writes elsewhere, mount a volume for that path. Check the health state and the log:

```bash
docker inspect --format '{{.State.Health.Status}}' globalstack-azure
docker logs globalstack-azure
```

## Everything is gone after a restart

This is expected. State is in memory. Redeploy after each start. Put your deployment in a script or use a runner so that it is repeatable.

## Leftover `globalstack-iothub-*` directories in the temp directory

Each start generates a certificate for the IoT Hub MQTT listener in a new temp directory and does not remove it. Delete the directories when no instance is running, or set `GLOBALSTACK_IOTHUB_MQTT_PORT=off`, or supply your own certificate with `GLOBALSTACK_IOTHUB_TLS_CERT_FILE` and `GLOBALSTACK_IOTHUB_TLS_KEY_FILE`.

## Still stuck

Collect the output of `npx globalstack doctor --json` and `npx globalstack status --json`, the failing request with its full response body, and for runners the `reports/` directory. See `SUPPORT.md` in the repository root for where to ask.
