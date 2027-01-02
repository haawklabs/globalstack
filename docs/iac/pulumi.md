# Pulumi

Pulumi works with GlobalStack through the **Azure Native provider** (`azure-native`), inside the Pulumi runner containers. There is one runner per language.

| Language | Platform | Image | Beta and CI evidence |
|---|---|---|---|
| TypeScript | `azure-pulumi-ts` | `ghcr.io/haawklabs/globalstack/azure-pulumi-ts:local` (Pulumi 3.273.0, Node.js 22) | Yes |
| Python | `azure-pulumi-py` | `ghcr.io/haawklabs/globalstack/azure-pulumi-py:local` (Pulumi 3.273.0, Python 3) | Matrix row `pulumi-py-runner`. |
| YAML | `azure-pulumi-yaml` | `ghcr.io/haawklabs/globalstack/azure-pulumi-yaml:local` (Pulumi 3.273.0) | Matrix row `pulumi-yaml-runner`. |

The Classic Azure provider (`@pulumi/azure`) is not supported and has not been tested.

## How the runner connects Pulumi to the emulator

The Azure Native provider talks to `https://management.azure.com` and to the Microsoft login hosts. The runner does not change provider endpoint settings. Inside the runner container, the deploy stage:

- maps `management.azure.com`, `login.microsoftonline.com` and the other login hostnames to `127.0.0.1` in the container's hosts file;
- starts a TLS proxy on port 443 that forwards those requests to the emulator, with a certificate generated for that run and trusted through `SSL_CERT_FILE` and `NODE_EXTRA_CA_CERTS`;
- sets the local service principal in `ARM_CLIENT_ID`, `ARM_CLIENT_SECRET`, `ARM_TENANT_ID` and `ARM_SUBSCRIPTION_ID`.

This happens only inside the container. Your host's name resolution is not changed. Your program stays ordinary Azure Native code; do not add endpoint or environment settings for the emulator to it.

The runner also:

- logs in to a local file backend, so no Pulumi Cloud account is used;
- creates a stack named `globalstack-smoke` with an empty passphrase;
- sets `azure-native:location`, `azure-native:subscriptionId`, `azure-native:tenantId` and `azure-native:disableInstanceDiscovery` on the stack.

## Project layout

Every Pulumi project needs these, whatever the language:

```text
my-project/
  metadata.json                              optional
  Pulumi.yaml
  globalstack/azuredeploy.json               copy from the rendered sample
  globalstack/azuredeploy.parameters.json    sets resourceGroupName and storageAccountName
```

The runner exports the two names from the parameters file as `GLOBALSTACK_RESOURCE_GROUP_NAME` and `GLOBALSTACK_STORAGE_ACCOUNT_NAME`, and `AZURE_LOCATION` as the location. After `pulumi up` it reads the resource group with that name from the emulator. Have your program read these variables, or use the same names in both places. `resourceGroupName` must start with `rg-`.

The `build` stage also checks for specific entry files:

- TypeScript: `Pulumi.yaml` with `main: bin/main.ts`, `bin/main.ts` calling `createStack` from `lib/stack.ts`, and `@pulumi/azure-native` in `package.json` dependencies.
- Python: `Pulumi.yaml` with `main: __main__.py`, plus `__main__.py` and `lib/stack.py`.
- YAML: a `Pulumi.yaml` with `runtime: yaml`, `resources:` and `outputs:`.

The quickest start is to copy the rendered `sample-task` directory and change the resources inside.

```bash
npm run render
cp -r dist/platform-images/azure-pulumi-ts/sample-task /absolute/path/to/my-project
```

### TypeScript

- `package.json` must list `@pulumi/azure-native` under `dependencies`. The sample pins `@pulumi/pulumi` 3.279.0 and `@pulumi/azure-native` 2.92.3.
- Dependencies are installed with `npm ci` when `package-lock.json` is present, otherwise with `npm install`. Both need network access from the container.
- The first run takes several minutes, most of it installing the provider. The beta run took about one minute for `deploy` and one and a half for `provider-lifecycle`.

A resource definition is plain Azure Native code:

```typescript
import * as resources from "@pulumi/azure-native/resources";
import * as storage from "@pulumi/azure-native/storage";

const location = process.env.AZURE_LOCATION ?? "eastus";

const resourceGroup = new resources.ResourceGroup("rg", {
  resourceGroupName: process.env.GLOBALSTACK_RESOURCE_GROUP_NAME ?? "rg-my-project",
  location,
});

const account = new storage.StorageAccount("acct", {
  accountName: process.env.GLOBALSTACK_STORAGE_ACCOUNT_NAME ?? "stmyproject01",
  resourceGroupName: resourceGroup.name,
  location,
  sku: { name: storage.SkuName.Standard_LRS },
  kind: storage.Kind.StorageV2,
  minimumTlsVersion: storage.MinimumTlsVersion.TLS1_2,
});
```

### Python

- `requirements.txt` is installed with `pip`. The sample pins `pulumi==3.273.0` and `pulumi-azure-native==3.30.0`.
- The entry files listed in `platform.json` must compile with `python3 -m py_compile`.

### YAML

- `Pulumi.yaml` must contain `runtime: yaml`, at least one `azure-native:` resource type, a `resources:` section and an `outputs:` section.
- The runner installs version 3.18.0 of the Azure Native provider plugin.

## Run it

```bash
LOCAL_TASK_PATH=/absolute/path/to/my-project \
  npm run smoke:platform-runners -- --platform=azure-pulumi-ts
```

If `pulumi up` fails, read `native-stderr.log` and `pulumi-install-stderr.log` in `dist/platform-images/azure-pulumi-ts/reports/`.

## Without the runner

The Linux host check runs the YAML program with a local file backend. It starts GlobalStack with `--tls` in strict proxy mode and uses the local service principal. The shell exports `HTTPS_PROXY` and `SSL_CERT_FILE` for the provider. The check requires a valid TLS tunnel and refuses direct access to Azure.

## Client checks

Run from the repository root on Linux x86-64 with Docker. Preparation needs network access. The rehearsal runs in an isolated network. The Client checks workflow records each result in the `client-results` artifact.

```bash
(
  set -e
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  export GSC_EMULATOR_IMAGE=globalstack-rehearsal:local
  docker build -t "$GSC_EMULATOR_IMAGE" -f templates/emulator/Dockerfile .
  for client in pulumi-py-runner pulumi-yaml-runner pulumi-host; do
    export GSC_CLIENT_KIT="$scratch/$client"
    bash scripts/e2e/second-container/prepare.sh "$client" "$GSC_CLIENT_KIT"
    bash scripts/e2e/client-rehearsal.sh "$client"
  done
)
```

The runner check runs all seven stages, including provider lifecycle and integration tests.

Each project creates a group, a storage account and a virtual network. A second apply must report no changes. The check changes the group tag, reads it through ARM, destroys the stack and checks that all three resources are gone.

## Verified

In the beta run, a TypeScript project with a resource group, a storage account and a key vault passed all stages: `up`, `preview --diff`, `refresh`, repeated `up`, drift reconcile, stack export and `destroy`.

The TypeScript sample uses Azure Native 2.x and the Python and YAML samples use 3.x. Results for one major version do not carry over to the other.
