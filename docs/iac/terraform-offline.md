# Terraform without network access

Terraform with the `azurerm` provider runs against GlobalStack from a container on a network without egress. `terraform init` installs the provider from a directory on disk, and `plan`, `apply` and `destroy` reach the emulator by Azure host names through its [HTTPS proxy for Azure hostnames](../evaluation/container-networking.md). No request leaves the network, and the configuration holds no endpoint.

Verified on 2026-12-16 with Terraform 1.17.1 and azurerm 4.81.0 on Linux x64: `init`, `plan`, `apply`, a `plan` with no changes and `destroy` of an `azurerm_resource_group`, an `azurerm_storage_account` and an `azurerm_storage_container`. `scripts/e2e/second-container-clients.sh` repeats it; see [Verified clients in a second container](../evaluation/second-container-clients.md). Other azurerm resources were not run this way; the list that works on one machine is in [Terraform](terraform.md#azurerm-early-support).

This needs GlobalStack 0.1.5 or later. In earlier versions an `azurerm_storage_container` fails through the proxy with `parsing Account ID: expected the account "<name>.blob.localhost" to use a domain suffix of "core.windows.net"`.

## What to download beforehand

On a machine with network access, collect two things in one directory, called `tf-offline` here:

```bash
mkdir -p tf-offline/bin tf-offline/providers tf-offline/seed
cd tf-offline

# 1. The Terraform CLI, checked against the published checksums.
curl -fsSLO https://releases.hashicorp.com/terraform/1.17.1/terraform_1.17.1_linux_amd64.zip
curl -fsSLO https://releases.hashicorp.com/terraform/1.17.1/terraform_1.17.1_SHA256SUMS
grep linux_amd64 terraform_1.17.1_SHA256SUMS | sha256sum -c -
unzip terraform_1.17.1_linux_amd64.zip terraform -d bin

# 2. The provider, as a filesystem mirror.
cat > seed/main.tf <<'HCL'
terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "= 4.81.0"
    }
  }
}
HCL
bin/terraform -chdir=seed providers mirror -platform=linux_amd64 "$PWD/providers"
```

`terraform providers mirror` checks HashiCorp's signature on the package and writes `providers/registry.terraform.io/hashicorp/azurerm/` with the provider archive, about 60 MB, and two JSON index files. Pin the same provider version in your own configuration. For another platform, change `-platform` and the zip name.

## Terraform settings

A CLI configuration file tells Terraform to install providers from the mirror only:

```hcl
provider_installation {
  filesystem_mirror {
    path = "/opt/terraform/providers"
  }
}
```

With no `direct` block next to it, `terraform init` never contacts a registry.

| Variable | Value | Why |
|---|---|---|
| `TF_CLI_CONFIG_FILE` | path of the file above | Without it Terraform reads `~/.terraformrc`. |
| `CHECKPOINT_DISABLE` | `1` | Turns off Terraform's version check, which calls a HashiCorp host. |
| `HTTPS_PROXY`, `NO_PROXY`, `SSL_CERT_FILE` | from `globalstack env --for-container <emulator-host>` | Send the provider's HTTPS requests to the emulator and trust its certificate. |
| `ARM_TENANT_ID`, `ARM_CLIENT_ID`, `ARM_CLIENT_SECRET`, `ARM_SUBSCRIPTION_ID` | from the same command | The local identity. The values are public. |

## Provider settings

None beyond the default block:

```hcl
provider "azurerm" {
  features {}
}
```

Do not set `metadata_host`, `environment`, `ARM_METADATA_HOSTNAME` or `ARM_ENDPOINT`. The provider keeps its built-in public cloud: it signs in at `login.microsoftonline.com`, sends management requests to `management.azure.com` and storage requests to `<account>.blob.core.windows.net`, and the proxy answers all three. A caller that addresses `management.azure.com` gets Azure host names in the endpoints a storage account or vault reports, so the provider's follow-up requests go through the proxy as well.

This differs from azurerm on one machine without the proxy, where `ARM_METADATA_HOSTNAME` points at the HTTPS listener and endpoints are reported under `.localhost`; see [Terraform](terraform.md#azurerm-early-support).

## Run

The emulator runs as on the [sandbox profile](../evaluation/sandbox-profile.md) page, with `GLOBALSTACK_TLS_PORT`, `GLOBALSTACK_TLS_DIR` and `GLOBALSTACK_AZURE_PROXY=strict`, under the name `globalstack` on an internal network `eval-net`. Any image with a shell and curl can hold Terraform, because the CLI and the provider are static binaries:

```bash
docker run --rm --network eval-net --env-file client.env \
  --env TF_CLI_CONFIG_FILE=/project/terraform.rc --env CHECKPOINT_DISABLE=1 \
  -v "$PWD/tf-offline/bin/terraform:/usr/local/bin/terraform:ro" \
  -v "$PWD/tf-offline/providers:/opt/terraform/providers:ro" \
  -v "$PWD/project:/project" --workdir /project \
  python:3.12-bookworm sh -c '
    curl -fsS "$GLOBALSTACK_ENDPOINT/_globalstack/tls/certificate" -o "$SSL_CERT_FILE" &&
    terraform init -input=false &&
    terraform apply -input=false -auto-approve &&
    terraform destroy -input=false -auto-approve'
```

`client.env` holds the output of `globalstack env --for-container globalstack` as `NAME=value` lines, without `export` and quotes. `project` holds your `.tf` files and the CLI configuration file as `terraform.rc`.

## Limits

- `terraform init` from a mirror writes a `.terraform.lock.hcl` with checksums for the mirrored platform only. Commit that file, or create it with `terraform providers lock -fs-mirror=<dir> -platform=<platform>` for each platform that will run the configuration.
- The apply of the three resources took about 80 seconds and the destroy about 20 seconds in the check.
- Modules from a registry or from Git need network access at `init`. Vendor them into the project.
- A backend other than `local` needs its own endpoint. The `azurerm` backend was not run.
- The AzAPI provider and OpenTofu were not run this way.
- The emulator creates a new certificate when its container is created again. Fetch the certificate again after that, or the provider reports an unknown certificate authority.
