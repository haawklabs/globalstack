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
cover the collection's `requirements.txt`. Use a separate temporary kit for Ansible.
The mount limits staging to 2 GiB. It allows Python to load native wheels and
disables device files and setuid privileges. Keep the mount until the rehearsal ends.

```bash
(
  set -e
  kit=$(mktemp -d)
  trap 'rmdir "$kit"' EXIT
  sudo mount -t tmpfs -o "size=2g,mode=0755,uid=$(id -u),gid=$(id -g),nosuid,nodev" tmpfs "$kit"
  trap 'sudo umount "$kit" && rmdir "$kit"' EXIT
  bash "$f/prepare-ansible.sh" "$kit"
  GSC_CLIENT_KIT="$kit" bash scripts/e2e/client-rehearsal.sh ans
)
```

To change the versions, set the image and the collection version, address and hash (the
Galaxy API lists them) in `clients.lock.json`, and the `ansible-core` line in
`ansible-requirements.txt` if that changes too. Then make the pins again, also for an image
with another Python version, and run the preparation in an empty kit:

```bash
(
  set -e
  kit=$(mktemp -d)
  trap 'rmdir "$kit"' EXIT
  sudo mount -t tmpfs -o "size=2g,mode=0755,uid=$(id -u),gid=$(id -g),nosuid,nodev" tmpfs "$kit"
  trap 'sudo umount "$kit" && rmdir "$kit"' EXIT
  bash "$f/prepare-ansible.sh" "$kit" --pins >"$kit/pins"
  cp "$kit/pins" "$f/ansible-requirements.txt"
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

The Docker runner checks the internal network, the isolated gateway, the strict proxy,
and the emulator certificate before starting a workload. Repository rehearsals launched
through the inspected runner also check the workload's network attachment and membership
before it starts. The fixed Ansible runner checks the client restrictions and grader
isolation as well. Trusted callers of `--client` supply Docker run arguments and have
900 seconds for the workload when no enclosing deadline is set.

- `arm.py` holds what each lifecycle step must report and leave stored, and checks it with its own read of the
  management API. A client sends `arm.py step <step> <resource ID> <api version> <properties> <refusal text>` its
  report as JSON. The fixed Ansible entry point validates the four ARM IDs in
  `clients.lock.json` before starting containers and requires a sealed proof.
  Trusted callers of `--client` can opt in with full ARM IDs in `GSC_PROVE`.
- `test_arm.py` gives the rules of `arm.py` and of `refused` wrong inputs, without containers.
- `negatives.sh` has `refused`, which requires the expected exit status and terminal diagnostic, and
  the broken isolation cases and failed provisioning. `together` and `settle` run checks side by side. Their outside host is a listener on a test network of its own. `ansible-negative.sh` adds the ones for the pins and the lifecycle.

What each claim rests on. The record is the activity log of the [grader interface](../../../docs/evaluation/grader-interface.md),
which listens only inside the emulator's container. `arm.py` marks in it where its own requests begin and end. The runner
seals the run before it reads the log. `arm.py` refuses the whole log when it does not match the seal receipt, when a
request is unanswered, failed, unfinished, refused or cut, or when a write belongs to no request. The marks have to pair. Each lifecycle effect belongs to its request and keeps its
position in the record. The effect must precede the independent observation that proves
it. Lock, unlock and purge each have their own checks. The final sealed ARM inventory
must match the empty baseline.

| Claim | From the server | From the client only |
|---|---|---|
| The client did the step | One request of its own: a direct read (a list step may use the unfiltered collection), an accepted write to the expected ID, a refused delete, or a delete that removed the expected ID | The marks that separate the steps |
| Nothing was written by an unchanged step | No change recorded for the client's requests, late writes included, no write sent, and the resource read back is the same | |
| The resource is stored as documented, or gone | `arm.py`'s own read after the step | |
| The lock refused the delete | The delete answered 409, and `ScopeLocked` in the activity log | That the module's whole error is that refusal |
| `changed`, failed and skipped | | The module's report |
| What the info modules show | | The module's report, compared in the playbook |
| Client and collection versions | | The files in the client container |

The [Client checks](../../../.github/workflows/client-checks.yml) workflow runs the Ansible
preparation, then the rehearsal and negative checks side by side, split between two jobs: weekly, before each release, on pull requests
that change these files, and by hand with `gh workflow run client-checks.yml`.
The two execution jobs depend on one run of the shared tests.

The fixed client has a read-only root, a bounded temporary directory and limits on CPU,
memory and processes. It runs without root or Linux capabilities. The grader must answer
on emulator loopback and refuse connections from the client network before the client
starts. Cleanup verifies that the containers and networks owned by the run are gone.

CI verifies both shards and retains a compact result for the tested commit. It includes
the running image ID from each shard, pinned client image, lock hashes, checked versions,
full resource IDs, supporting response statuses
and sequence numbers, seal head, final state, isolation, cleanup and refusal results.
It contains no resource bodies or raw workload output. The case ID identifies the expected
refusal category and the result records its exit status. The group membership assertion
shares the successful named read and its sequence number.

The checked-in playbook and its step marks are trusted. The proof checks them against
emulator observations and refuses incomplete records. The trusted boundary includes
the checked-in fixtures and the seal receipt collected by the host.

## Comparing release measurements

Run the same sandbox profile checkout against the 0.1.10 image and the candidate image
on one runner class and architecture. Use the same configuration, dependencies, workload
and cache policy. Keep at least three separate reports per image from fresh containers.
Measure installed package bytes using the same installation method for both releases.
Use the release version from the image's `org.opencontainers.image.version` label.
When building the candidate, set that label to its intended version. Select a
separate local client image ID with `--client-image` and provide the SDK installation
with `--client-modules scripts/evaluation/sandbox-client/node_modules`. Prepare it with
`npm ci --ignore-scripts --prefix scripts/evaluation/sandbox-client`. Use the same client
image and SDK installation for both releases. The comparison requires identical executed
checks and a successful SDK read.

For each release, put the raw profile reports into a JSON object with `version`, `runner`,
`cache`, `installedBytes` and `reports`. Compare the two objects with
`node scripts/evaluation/sandbox-profile.mjs --compare baseline.json candidate.json`.
Each file can hold up to 1 MiB. The comparison flags increases in package size and in
the medians for image size, startup time, idle memory, memory after the workload,
sampled peak memory, cgroup peak memory and workload time. It also flags increases in
the highest sampled and cgroup peaks observed for each release. Investigate each increase
before accepting the comparison.

Record rehearsal cost separately. Measure cold preparation time and installed kit bytes,
then warm execution time and peak memory. Retain the wall time and runner minutes for
both shards. Use these runs to compare full kit compilation and verified kit reuse before
extending the rehearsal to another tool.
