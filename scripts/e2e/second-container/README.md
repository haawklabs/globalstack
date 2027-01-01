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

## Prepare and run Ansible

The script needs Docker, curl and jq. The runner also needs Python 3 on the host to check the record of requests. It takes the image, the collection archive and
every Python package from `clients.lock.json` and `ansible-requirements.txt`, checks
their SHA-256 hashes, installs without network access and fails if the packages do not
cover the collection's `requirements.txt`. `$k/ans` must not exist yet.

```bash
bash "$f/prepare-ansible.sh" "$k"
bash scripts/e2e/client-rehearsal.sh ans
```

To change the versions, set the image and the collection version, address and hash (the
Galaxy API lists them) in `clients.lock.json`, and the `ansible-core` line in
`ansible-requirements.txt` if that changes too. Then make the pins again, also for an image
with another Python version, and run the preparation in an empty kit:

```bash
(
  kit=$(mktemp -d "$f/.pins.XXXXXXXX") || exit
  trap 'rm -rf -- "$kit"' EXIT
  bash "$f/prepare-ansible.sh" "$kit" --pins >"$kit/pins" &&
    mv -T -- "$kit/pins" "$f/ansible-requirements.txt"
)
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

## Checks shared by the clients

Before a client starts, the runner (except for PowerShell) requires an internal network
with an isolated gateway that holds only the emulator and the client, and runs `probe.mjs`:
no direct connection out, a strict proxy that refuses outside hosts, and an HTTPS
management request that succeeds with the emulator certificate.

- `arm.py` holds what each lifecycle step must report and leave stored, and checks it with its own read of the
  management API. A client sends `arm.py step <step> <resource ID> <api version> <properties> <refusal text>` its
  report as JSON. With `GSC_PROVE` set to the resource names, the runner then reads the emulator's record of requests
  from outside the client and runs `arm.py proven`, which requires the client's own requests for every step.
  The `ansible-*.yml` files do this for Ansible, with the names under `proven` in `clients.lock.json`.
- `test_arm.py` gives the rules of `arm.py` and of `refused` wrong inputs, without containers.
- `negatives.sh` has `refused`, which requires a command to end on a given message, and
  the broken isolation cases and failed provisioning. `together` and `settle` run checks side by side. Their outside host is a listener on a test network of its own. `ansible-negative.sh` adds the ones for the pins and the lifecycle.

What each claim rests on. The record is the activity log of the [grader interface](../../../docs/evaluation/grader-interface.md),
which listens only inside the emulator's container. `arm.py` marks in it where its own requests begin and end. The runner
seals the run before it reads the log. `arm.py` rejects a log that does not match the seal receipt. It also rejects
recorder refusals, handler failures, unanswered or unfinished requests, cut entries and writes that belong to no
request. A completed HTTP error can be followed by a retry. Each step still needs qualifying activity.
The marks must pair. The grader rejects writes and removals attributed to client requests made after the last step. Late writes count against the request that caused them, even when recorded after the final mark.

| Claim | From the server | From the client only |
|---|---|---|
| The client did the step | One request of its own: a direct read (a list step may use the unfiltered collection), an accepted write, a refused delete, or a delete that removed the resource | The marks that separate the steps |
| Nothing was written by an unchanged step | No change recorded for the client's requests, late writes included, no write sent, and the resource read back is the same | |
| The resource is stored as documented, or gone | `arm.py`'s own read after the step | |
| The lock refused the delete | The delete answered 409, and `ScopeLocked` in the activity log | That the module's whole error is that refusal |
| `changed`, failed and skipped | | The module's report |
| What the info modules show | | The module's report, compared in the playbook |
| Client and collection versions | | The files in the client container |

The [Client checks](../../../.github/workflows/client-checks.yml) workflow runs the Ansible
preparation, then the rehearsal and negative checks side by side, split between two jobs: weekly, before each release, on pull requests
that change these files, and by hand with `gh workflow run client-checks.yml`.
