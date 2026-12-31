# Getting started

This page takes you from a clone to a deployed ARM template that you wrote yourself. It uses only `curl`, so you can see every request before you move on to an IaC tool.

GlobalStack runs on your machine. It does not create Azure resources and it does not need an Azure account.

## Requirements

- Node.js 22.23 or newer and npm 10.9.9 or newer.
- `curl`.
- Docker, only if you want to run the container or the [IaC runners](iac/README.md).

CI runs the main test suite on Linux and selected native tests on Linux, macOS and Windows. Docker workloads, complete platform matrices and live-cloud checks have separate requirements. Features that start containers, such as native Functions workers, local AKS clusters and the IaC runners, need a Linux Docker engine and are tested only on Linux hosts.

Each [release](https://github.com/haawklabs/globalstack/releases) publishes a container image, `ghcr.io/haawklabs/globalstack`, and an npm tarball as a release asset. The same package is on the npm registry as [`globalstack-azure`](https://www.npmjs.com/package/globalstack-azure): `npm install --global globalstack-azure` installs the `globalstack` command, which replaces `npx globalstack` in the steps below. This guide runs it from a checkout; [Run it in a container](#run-it-in-a-container) uses the published image.

## Install

```bash
git clone https://github.com/haawklabs/globalstack.git
cd globalstack
npm ci
```

## Start the emulator

```bash
npx globalstack start
```

The command prints every endpoint it opened and the variable that changes each port:

```text
GlobalStack 0.2.0 is ready.

  Management API         http://127.0.0.1:4770          GLOBALSTACK_ARM_PORT
  Blob storage           http://127.0.0.1:10000         GLOBALSTACK_BLOB_PORT
  Queue storage          http://127.0.0.1:10001         GLOBALSTACK_QUEUE_PORT
  ...

Health: http://127.0.0.1:4770/_globalstack/health
Tools:  eval "$(globalstack env)"
State is in memory. Press Ctrl+C to stop.
```

The full list of ports is in [Endpoints](endpoints.md).

Useful options:

| Option | Effect |
|---|---|
| `--port <n>`, `-p <n>` | Port of the management API. Default 4770. `0` binds a free port. |
| `--host <address>` | Address every listener binds. Default `127.0.0.1`. |
| `--random-ports` | Bind a free port for every listener whose port you did not set with a flag or a variable. |
| `--version`, `-v` | Print the version. |
| `--help`, `-h` | Show help. `globalstack <command> --help` shows the options of one command. |

`status` and `env` talk to a running instance. `globalstack --help` lists the other commands.

```bash
npx globalstack status
eval "$(npx globalstack env)"
```

`status` prints the version and the endpoints. `env` prints `export` lines for the endpoint and local identity variables that Azure tools read, such as `ARM_ENDPOINT`, `ARM_SUBSCRIPTION_ID` and `AZURE_ACCESS_TOKEN`. Both accept `--endpoint <url>` when the management API is not on `http://127.0.0.1:4770`. `env --shell powershell` prints PowerShell syntax.

Management state is held in memory. Stopping the process discards every resource unless you set [`GLOBALSTACK_STATE_DIR`](state.md).

### Other ways to start

| Command | What starts |
|---|---|
| `npx globalstack start` | Management API, local data planes and the portal. |
| `npm run hybrid:emulator` | The same process, without the endpoint list. |
| `npm start` | The management API only, on port 4770. No data-plane ports. |
| `npm run demo` | Deploys and checks an example on a temporary server or the loopback server in `GLOBALSTACK_ENDPOINT`. |

## Run it in a container

Run the published image:

```bash
docker run --rm -p 127.0.0.1:4770:4770 ghcr.io/haawklabs/globalstack:0.2.0
```

Or build the image from the checkout and run it:

```bash
docker build -t ghcr.io/haawklabs/globalstack/azure-emulator:local -f templates/emulator/Dockerfile .
docker run --rm -p 127.0.0.1:4770:4770 ghcr.io/haawklabs/globalstack/azure-emulator:local
```

This publishes only the management API. Some services require a backend or Docker workloads. Publish the [ports](endpoints.md) you need with more `-p` options, for example `-p 127.0.0.1:10000:10000` for Blob storage.

From a checkout with dependencies installed, run `GLOBALSTACK_ENDPOINT=http://127.0.0.1:4770 npm run demo` in another POSIX shell to test the container.

A Compose file with the emulator, a PostgreSQL backend and a MySQL backend is in `templates/docker-compose.globalstack-azure.yml`:

```bash
mkdir -p templates/volume
GLOBALSTACK_UID=$(id -u) GLOBALSTACK_GID=$(id -g) docker compose -f templates/docker-compose.globalstack-azure.yml up -d globalstack-azure
```

The Compose file keeps control-plane state in `templates/volume/state`, so resources are still there after `docker compose restart`. The two variables run the container as you, the owner of that directory; without them it runs as user 1000. See [Configuration](configuration.md#persistent-state) for what is saved.

The image runs as a non-root user. The Compose file also makes its root filesystem read-only. The container has no access to the Docker socket. Features that start containers need an explicit opt-in, described in [Troubleshooting](troubleshooting.md#docker-workloads-are-disabled).

## Check that it is running

```bash
curl --fail http://127.0.0.1:4770/_globalstack/health
```

The response has `"status": "ok"`, the version and the list of open endpoints. The health route needs no token.

## The local token and identity

Every management request except health, token and discovery routes needs a bearer token. GlobalStack accepts one fixed token:

```text
globalstack-local-token
```

This value is public and is the same on every installation. It is not a secret and it grants nothing outside your local emulator. Do not treat the emulator as protected by it: anyone who can reach the ports can use it.

The local identity that goes with the token:

| Setting | Value |
|---|---|
| Subscription ID | `00000000-0000-0000-0000-000000000000` |
| Tenant ID | `00000000-0000-0000-0000-000000000000` |
| Client ID | `11111111-1111-1111-1111-111111111111` |
| Client secret | `globalstack` |
| Object ID | `22222222-2222-2222-2222-222222222222` |
| Bearer token | `globalstack-local-token` |

Requests for any other subscription ID return `403 AuthorizationFailed`. You can change these values with the variables in [Configuration](configuration.md#local-identity).

Tools that insist on asking for a token can use the local token endpoint. It accepts the client ID and secret above and returns an unsigned JWT that the emulator also accepts:

```bash
curl -s -X POST "http://127.0.0.1:4770/00000000-0000-0000-0000-000000000000/oauth2/v2.0/token" \
  -d "grant_type=client_credentials" \
  -d "client_id=11111111-1111-1111-1111-111111111111" \
  -d "client_secret=globalstack" \
  -d "scope=https://management.azure.com/.default"
```

## Deploy your own template

The steps below were run against GlobalStack 0.1.0 exactly as written.

Set three variables so the commands stay short:

```bash
export GS=http://127.0.0.1:4770
export SUB=00000000-0000-0000-0000-000000000000
export TOKEN=globalstack-local-token
```

### 1. Create a resource group

```bash
curl -s -X PUT "$GS/subscriptions/$SUB/resourcegroups/rg-quickstart?api-version=2021-04-01" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"location":"eastus"}'
```

The response is `201` with `"provisioningState": "Succeeded"`.

### 2. Write a template

Save this as `main.json`. It creates a storage account and a key vault and returns two outputs.

```json
{
  "$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
  "contentVersion": "1.0.0.0",
  "parameters": {
    "storageName": { "type": "string" },
    "vaultName": { "type": "string" },
    "location": { "type": "string", "defaultValue": "[resourceGroup().location]" }
  },
  "resources": [
    {
      "type": "Microsoft.Storage/storageAccounts",
      "apiVersion": "2023-01-01",
      "name": "[parameters('storageName')]",
      "location": "[parameters('location')]",
      "sku": { "name": "Standard_LRS" },
      "kind": "StorageV2",
      "properties": { "minimumTlsVersion": "TLS1_2" }
    },
    {
      "type": "Microsoft.KeyVault/vaults",
      "apiVersion": "2023-07-01",
      "name": "[parameters('vaultName')]",
      "location": "[parameters('location')]",
      "properties": {
        "tenantId": "[subscription().tenantId]",
        "sku": { "family": "A", "name": "standard" },
        "enableRbacAuthorization": true
      }
    }
  ],
  "outputs": {
    "blobEndpoint": {
      "type": "string",
      "value": "[reference(resourceId('Microsoft.Storage/storageAccounts', parameters('storageName'))).primaryEndpoints.blob]"
    },
    "vaultUri": {
      "type": "string",
      "value": "[reference(resourceId('Microsoft.KeyVault/vaults', parameters('vaultName'))).vaultUri]"
    }
  }
}
```

### 3. Deploy it

A deployment request wraps the template and its parameter values. Build the request body from `main.json` and send it:

```bash
node -e '
const fs = require("fs");
const template = JSON.parse(fs.readFileSync("main.json", "utf8"));
fs.writeFileSync("deployment.json", JSON.stringify({
  properties: {
    mode: "Incremental",
    template,
    parameters: {
      storageName: { value: "stquickstart01" },
      vaultName: { value: "kv-quickstart01" }
    }
  }
}));'

curl -s -X PUT "$GS/subscriptions/$SUB/resourcegroups/rg-quickstart/providers/Microsoft.Resources/deployments/quickstart?api-version=2021-04-01" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  --data @deployment.json
```

The response is `201`. Check these fields:

```json
{
  "properties": {
    "provisioningState": "Succeeded",
    "outputs": {
      "blobEndpoint": { "type": "String", "value": "https://stquickstart01.blob.core.windows.net/" },
      "vaultUri": { "type": "String", "value": "https://kv-quickstart01.vault.azure.net/" }
    }
  }
}
```

To see each resource the deployment wrote, send the header `x-globalstack-diagnostics: include`. The response then has a `globalstackDeploymentSteps` array, which Azure does not return.

The endpoint values use Azure hostnames. To call them locally, send the request to the local port and keep the hostname in the `Host` header. See [Endpoints](endpoints.md).

### 4. Read a resource

```bash
curl -s "$GS/subscriptions/$SUB/resourceGroups/rg-quickstart/providers/Microsoft.Storage/storageAccounts/stquickstart01?api-version=2023-01-01" \
  -H "Authorization: Bearer $TOKEN"
```

List everything in the group:

```bash
curl -s "$GS/subscriptions/$SUB/resourceGroups/rg-quickstart/resources?api-version=2021-04-01" \
  -H "Authorization: Bearer $TOKEN"
```

### 5. Use a data plane

Write and read a Key Vault secret in the vault you just deployed. The request goes to the local Key Vault port, and the `Host` header selects the vault:

```bash
curl -s -X PUT "http://127.0.0.1:10003/secrets/demo?api-version=7.4" \
  -H "Host: kv-quickstart01.vault.azure.net" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"value":"hello"}'

curl -s "http://127.0.0.1:10003/secrets/demo?api-version=7.4" \
  -H "Host: kv-quickstart01.vault.azure.net" \
  -H "Authorization: Bearer $TOKEN"
```

This step needs the full emulator (`npx globalstack start`), not `npm start`.

### 6. Clean up

```bash
curl -s -X DELETE "$GS/subscriptions/$SUB/resourcegroups/rg-quickstart?api-version=2021-04-01" \
  -H "Authorization: Bearer $TOKEN"
```

A later `GET` of the group returns `404`. The delete returns `202`.

## What happens with unsupported resources

GlobalStack does not accept resource types it does not emulate. A request for one returns `501`:

```json
{
  "error": {
    "code": "GlobalStackResourceTypeNotEmulated",
    "message": "GlobalStack does not emulate Azure resource type Microsoft.Network/networkWatchers."
  }
}
```

A direct request under a resource group, or a template, with an unknown provider namespace outside `Microsoft.` returns `404 InvalidResourceNamespace`.

The supported services are listed in [Services](services/README.md).

## Next steps

- [Endpoints](endpoints.md): ports and `Host` header routing for data planes.
- [IaC tools](iac/README.md): Bicep, ARM templates, Azure CLI, Terraform, OpenTofu, Pulumi and Ansible.
- [Configuration](configuration.md): every `GLOBALSTACK_*` variable.
- [Troubleshooting](troubleshooting.md): common errors and their fixes.
