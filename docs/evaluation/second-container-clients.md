# Verified clients in a second container

[Clients in another container](container-networking.md) describes how an unmodified Azure client in one container reaches GlobalStack in another by Azure host names. This page lists the real clients that were run that way, their versions, and what each one did.

The setup is the documented one and nothing else: the emulator with `GLOBALSTACK_TLS_PORT`, `GLOBALSTACK_TLS_DIR` and `GLOBALSTACK_AZURE_PROXY=strict` on a Docker network created with `--internal`, and a client container that gets the variables printed by `globalstack env --for-container globalstack` and fetches the certificate from `/_globalstack/tls/certificate`. TLS verification is on in every client. No client flag, endpoint setting or code change points at the emulator.

## Results

Run on 2026-12-16 on a 4 vCPU Linux x64 virtual machine with Docker Engine 29, against the emulator image built from the commit that became release 0.1.5, which holds the fix named under [Found and fixed](#found-and-fixed).

| Client | Version | Operations | Result | Time |
|---|---|---|---|---|
| Azure CLI | 2.92.0, image `mcr.microsoft.com/azure-cli:2.92.0` | `az login --service-principal`; `az group create`; `az storage account create`; `az storage container create`, `az storage blob upload` and `download` with `--auth-mode key`; `az keyvault create`; `az keyvault secret set` and `show`; `az deployment group create` with an ARM JSON template; `az group delete` | pass | 12 s |
| Bicep CLI | 0.48.1, standalone binary | `bicep build` of a storage account template in a container without a network; the compiled template deployed with `az deployment group create` from the Azure CLI container | pass | 6 s |
| Terraform | 1.17.1 with `hashicorp/azurerm` 4.81.0 | `init` from a filesystem mirror, `plan`, `apply`, a `plan` with no changes and `destroy` of a resource group, a storage account and a blob container | pass | 108 s |
| Azure SDK for Python | Python 3.12.16; `azure-identity` 1.27.1, `azure-mgmt-resource` 26.0.0, `azure-storage-blob` 12.31.1, `azure-core` 1.41.0 | `ClientSecretCredential`; create a resource group; create a storage account; `listKeys`; create a container, upload and download a blob with the account key; delete the group | pass | 5 s |
| any | curl in the Azure CLI image | a request to an outside host through the proxy and one that bypasses it both fail | pass | 1 s |

The whole run, with the image build, took 135 seconds.

On 2026-12-28 the Azure CLI, Bicep and Terraform clients ran again, in the same versions, on a 16 vCPU Linux x64 virtual machine against an emulator image built from commit `16842c55`. All three passed, in 13, 8 and 115 seconds. The tests had grown by these steps:

- Azure CLI: a tag update of the group, and a template deployment with a refused parameter followed by a good one.
- Bicep: a deployment with an invalid account name, after which the group still holds only the first account with its old tag, and then a good deployment with a changed parameter.
- Terraform: the repair of a tag changed outside Terraform, a `destroy` stopped by a management lock, and `destroy` after the lock is gone.

The report names the versions of these three clients. A client whose image or directory of offline files is missing is reported as `SKIP`, never as `PASS`. The containers, the network and the temporary files are removed after a failure too.

How each result is checked: every Azure CLI command is compared with an expected value, the downloaded blob is compared with the uploaded one, the Terraform run reads the container back from the management API after `apply` and gets `404` for the resource group after `destroy`, and the Python script asserts on each step. A client passes when its container exits with 0.

### Clients run from a prepared kit

Ten additional client workflows ran through `scripts/e2e/client-rehearsal.sh`, each against a new emulator. The client files are staged beforehand as described in [the kit's README](../../scripts/e2e/second-container/README.md). All ten passed on 2026-12-24 ([#597](https://github.com/haawklabs/globalstack/pull/597)). The versions are those of the recorded run, not always those pinned now.

| Client | Version in the run | What it did |
|---|---|---|
| Azure SDK for JavaScript | `@azure/identity` 4.14.1, `@azure/arm-resources` 8.0.0, `@azure/arm-storage` 21.0.0, `@azure/storage-blob` 12.34.0 | group and storage account; write, overwrite, read and delete a blob; the error for a missing blob; removal of the group |
| Azure SDK for .NET | .NET 8, `Azure.Identity` 1.21.0, `Azure.ResourceManager.Storage` 1.9.0, `Azure.Storage.Blobs` 12.26.0, `Azure.Core` 1.65.1 ([#629](https://github.com/haawklabs/globalstack/pull/629)) | the same |
| Azure SDK for Java | Java 21, `azure-identity` 1.18.1, `azure-resourcemanager-resources` 2.56.2, `azure-resourcemanager-storage` 2.55.0, `azure-storage-blob` 12.31.0 | the same |
| Azure SDK for Go | `azidentity` 1.15.0, `armresources` 1.2.0, `armstorage` 1.8.1, `azblob` 1.8.4, `azcore` 1.23.3 | the same |
| Terraform with AzAPI | Terraform 1.17.1, AzAPI 2.7.0; again with AzAPI 2.14.0 by 2026-12-29 ([#1071](https://github.com/haawklabs/globalstack/pull/1071)) | group and storage account; a refused API version; repair of a changed tag; a plan without changes; destroy |
| OpenTofu with AzAPI | OpenTofu 1.11.5, AzAPI 2.7.0 | the same |
| Pulumi | Pulumi 3.281.0, Azure Native 3.18.0, a YAML program | a resource group; stack output; refresh and repair of a changed tag; a preview without changes; destroy |
| Ansible | ansible-core 2.21.6, `azure.azcollection` 4.3.0 | a resource group: create, repeat without a change, update a tag, read, remove |
| Azure Developer CLI | 1.11.0 with Bicep 0.29.47 | `azd up` of a Bicep project; outputs; a refused template; `azd provision` with a changed parameter; `azd down` |
| Azure PowerShell | Az.Accounts 5.5.5, Az.Resources 10.2.3, Az.Storage 9.8.0, Az.KeyVault 6.6.2 | groups and tags, storage and Key Vault cmdlets, removal |

The PowerShell container shares the network namespace of the emulator and uses its loopback addresses, because the cmdlets need [a registered environment](../iac/azure-powershell.md). The other nine reach the emulator over the internal network by Azure host names.

These runs check the emulator with real clients. They do not compare its answers with Azure.

## What each client needed

Every client needed the variables from `globalstack env --for-container` and the certificate file. Beyond that:

| Client | Additional setup |
|---|---|
| Azure CLI | None. It stays on its default cloud, `AzureCloud`, and signs in with `az login --service-principal -u "$AZURE_CLIENT_ID" -p "$AZURE_CLIENT_SECRET" --tenant "$AZURE_TENANT_ID"`. No `az cloud register` is needed, unlike [the Azure CLI on one machine](../iac/azure-cli.md). `az storage` data commands need `--auth-mode key`. |
| Bicep CLI | None. It compiles without a network. The Azure CLI image holds no Bicep binary and cannot download one here, so `az deployment group create --template-file main.bicep` does not work in it; compile first and deploy the JSON. |
| Terraform | A provider mirror on disk, `TF_CLI_CONFIG_FILE` and `CHECKPOINT_DISABLE=1`. The provider block is `features {}` only. See [Terraform without network access](../iac/terraform-offline.md). |
| Azure SDK for Python | Wheels installed from a directory with `pip install --no-index --find-links`. The blob client is built with the account key, not with the credential. |

## Run it yourself

```bash
GSC_TF_MIRROR=/path/to/tf-offline GSC_PY_WHEELS=/path/to/wheels bash scripts/e2e/second-container-clients.sh
```

The script builds the emulator image, creates an internal network, starts the emulator under the [sandbox profile](sandbox-profile.md) flags, runs each client in a container of its own, prints a table with pass, fail or skip per client, and removes everything it created. It never pulls a client image or downloads client files; only the emulator image build may fetch its base image and packages. A client whose image or offline files are missing is reported as `SKIP`, which does not fail the run.

| Variable | Default | Meaning |
|---|---|---|
| `GSC_TF_MIRROR` | not set | Directory with `bin/terraform` and `providers/`, built as in [Terraform without network access](../iac/terraform-offline.md#what-to-download-beforehand). |
| `GSC_PY_WHEELS` | not set | Directory with the wheels. Fill it with `pip download --only-binary=:all: -d <dir> azure-identity azure-mgmt-resource azure-storage-blob`, run in the Python image. |
| `GSC_EMULATOR_IMAGE` | built from `templates/emulator/Dockerfile` | An emulator image to use instead of building one. |
| `GSC_AZ_IMAGE` | `mcr.microsoft.com/azure-cli:2.92.0` | Azure CLI image. |
| `GSC_PYTHON_IMAGE` | `python:3.12-bookworm` | Image for the Python client and for the container that holds Terraform. |
| `GSC_BICEP_IMAGE` | `ghcr.io/haawklabs/globalstack/bicep:0.48.1` | Image with the Bicep CLI as entry point, built from `experiments/production-scenarios/tools/bicep`. |

Before each release, Client checks runs 15 pinned client rehearsals in containers without egress and requires every row to pass. The workflow puts the table in the job summary and uploads JSON and Markdown. A published release includes the table in its notes and both files as assets.

## Found and fixed

Terraform azurerm failed on `azurerm_storage_container` with `parsing Account ID: expected the account "<name>.blob.localhost" to use a domain suffix of "core.windows.net"`, and creating the storage account took over two minutes. The emulator reports storage and Key Vault endpoints under `.localhost` to azurerm, the Azure CLI and Azure PowerShell so that their follow-up requests return to it. Through the proxy that was wrong: the caller reaches the Azure names and cannot reach `.localhost` names of another container. A caller that addresses `management.azure.com` now gets Azure host names.

## Limits found

- **Bearer tokens on Blob, Queue and Table storage.** The storage listeners refuse the token of the local service principal with `401 InvalidAuthenticationInfo`, as they do on one machine. `az storage ... --auth-mode login` and a `BlobServiceClient` built with a credential fail; use the account key. `GLOBALSTACK_ENTRA_DATA_PLANE_TRUST` and the token trust files in [Configuration](../configuration.md#token-trust-files) change that and were not run here.
- **The certificate changes with the emulator container.** With `GLOBALSTACK_TLS_DIR` on a `tmpfs`, a new emulator container creates a new certificate. A client that kept the old file fails with a certificate verification error until it fetches the certificate again.
- **Terraform timing.** The apply of three resources took about 80 seconds and the destroy about 20 seconds.

## Not verified

- **Bicep through `az`**, that is `az deployment group create --template-file main.bicep` with a Bicep binary installed for the Azure CLI.
- **Azure PowerShell from a network of its own.** It ran only in the emulator's network namespace.
- **`azurerm` with OpenTofu**, and Pulumi programs in a language other than YAML.
- **Later pins of the kit.** No run is recorded for OpenTofu with AzAPI 2.14.0, `azcore` 1.24.1 for Go or `azure-storage-blob` 12.37.3 for Java.
- Any service other than resource groups, deployments, storage accounts, Blob storage and Key Vault secrets, except the queue, table and Key Vault cmdlets of Azure PowerShell. Of management locks, only one `CanNotDelete` lock on a resource group was tested, set and removed with curl.
