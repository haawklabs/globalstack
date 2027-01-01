# Rehearse Azure clients against disposable local state

Run from the repository root on Linux x86-64 with Docker. Stage trusted dependencies
while connected. The rehearsal uses local images only. Each invocation creates a new
emulator and client on an isolated internal bridge, or a shared loopback-only network
for PowerShell. The clients trust the emulator certificate and use synthetic credentials.
Keep the kit outside the checkout. Do not mount cloud profiles or an existing state directory.

```bash
export GSC_CLIENT_KIT=$(mktemp -d)
export GSC_EMULATOR_IMAGE=globalstack-rehearsal:local
docker build -t "$GSC_EMULATOR_IMAGE" -f templates/emulator/Dockerfile .
f=$PWD/scripts/e2e/second-container
k=$GSC_CLIENT_KIT
mkdir -p "$k"/{bin,net,java,pulumi}
```

Stage only the rows you plan to run. Pull the named images before disconnecting.
The PowerShell and azd scripts pin their Microsoft images by digest. For these two,
use the image strings in powershell.sh and ../client-rehearsal.sh with docker pull.

| Argument | Client and preparation | What the check exercises |
| --- | --- | --- |
| js | npm command below, using the emulator image for Node | Typed creation, resource ID lookup and blob recovery |
| net | .NET 8 SDK image | Worker reads after overwrite, deletion and recovery |
| java | Maven with Java 21 | ARM provisioning, Blob reads and missing-object handling |
| go | Go 1.26.11 and python:3.12-bookworm as the runtime image | Polling, byte comparison and deferred cleanup |
| terraform | Terraform 1.17.1 and AzAPI 2.14.0 | Version rejection, repair, drift and destroy |
| tofu | OpenTofu 1.11.5 and AzAPI 2.14.0 | Same scenario with the OpenTofu registry mirror |
| pulumi | Pulumi 3.281.0, YAML 1.39.2, Azure Native 3.18.0 | Stack output, refresh, repair and clean preview |
| ans | Ansible Core 2.21.6 and azure.azcollection 4.3.0 | Resource group, storage account, Key Vault and virtual network: repeat without changes, update, read, refused delete under a lock, retry and removal |
| azd | Place the executable Bicep 0.29.47 at $k/bin/bicep | Project outputs, invalid template, changed parameter and teardown |
| ps | Azure PowerShell image in powershell.sh | Group tags, storage operations, Key Vault and removal |

## Prepare SDK clients

```bash
npm install --prefix "$k" --ignore-scripts @azure/arm-resources@8.0.0 @azure/arm-storage@21.0.0 @azure/identity@4.14.1 @azure/storage-blob@12.34.0
cp "$f"/dotnet/{Client.csproj,Program.cs} "$k/net/"
docker run --rm -v "$k/net:/work" -w /work mcr.microsoft.com/dotnet/sdk:8.0 dotnet publish -o /work/out
cp "$f/java/pom.xml" "$k/java/"
docker run --rm -v "$k/java:/work" -w /work maven:3.9-eclipse-temurin-21 mvn -B org.apache.maven.plugins:maven-dependency-plugin:3.8.1:copy-dependencies -DoutputDirectory=/work/lib
docker pull python:3.12-bookworm
mkdir -p "$k/go"
(cd "$f/go" && CGO_ENABLED=0 go build -mod=readonly -o "$k/go/storage-check" .)
```

## Prepare infrastructure clients

Use python:3.12-bookworm for Terraform, OpenTofu and Pulumi. Put the verified Linux
executables in $k/bin/terraform and $k/bin/tofu. Place the original AzAPI provider
zip in both $k/providers/registry.terraform.io/azure/azapi/ and
$k/providers/registry.opentofu.org/azure/azapi/ after verifying the publisher checksum.
Extract the Pulumi distribution so the executable is $k/pulumi/cli/pulumi.

```bash
export PULUMI_HOME="$k/pulumi"
"$PULUMI_HOME/cli/pulumi" plugin install resource azure-native 3.18.0
"$PULUMI_HOME/cli/pulumi" plugin install language yaml 1.39.2
```

## Prepare Ansible

The script needs Docker, curl and jq. It takes the image, the collection archive and
every Python package from `clients.lock.json` and `ansible-requirements.lock`, checks
their SHA-256 hashes and installs without network access. `$k/ans` must not exist yet.

```bash
bash "$f/prepare-ansible.sh" "$k"
```

## Run

```bash
bash scripts/e2e/client-rehearsal.sh js
# Or, after staging every row
for client in js net java go terraform tofu pulumi ans azd ps; do
  bash scripts/e2e/client-rehearsal.sh "$client" || exit 1
done
```

A nonzero exit means the rehearsal failed or a prerequisite was missing. The runner
discards the emulator and client on exit, including after a failed assertion. Keep
diagnostic output private. These checks cover the specified workflows with local
state. They do not establish Azure parity, real tenant access, quotas or billing.

## Isolation checks

Before a client starts, the runner (except for PowerShell) requires an internal network with an isolated gateway
that holds only the emulator and the client, and runs `probe.mjs` on it. The probes
require a direct connection out to fail, the proxy to answer 403 for an outside host
and an HTTPS management request to succeed with the emulator certificate.

`ansible-negative.sh` breaks these safeguards and the Ansible pins one at a time and
requires each run to fail for that reason. It needs the kit, `GSC_EMULATOR_IMAGE` and
internet access for its open network.

## Continuous integration

The [Client checks](../../../.github/workflows/client-checks.yml) workflow runs the Ansible
preparation, the rehearsal and the negative checks. It runs weekly, on pull requests
that change these files and by hand:

```bash
gh workflow run client-checks.yml
```
