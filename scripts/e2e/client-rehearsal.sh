#!/bin/bash
# From a clean checkout, follow the staging instructions in second-container/README.md.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${GSC_EMULATOR_IMAGE:?Build and select a local emulator image}"
t=$(realpath "${GSC_CLIENT_KIT:?Set the prepared client directory}")
f=$PWD/scripts/e2e/second-container
run(){ bash scripts/e2e/second-container-clients.sh --client "$@"; }
case "${1:-}" in
js)
  run -u 0 \
    -v "$t/node_modules:/sample/node_modules:ro" \
    -v "$f/javascript-sdk.mjs:/sample/run.mjs:ro" "$GSC_EMULATOR_IMAGE" node /sample/run.mjs ;;
net)
  run \
    -v "$t/net/out:/client:ro" \
    -e DOTNET_CLI_TELEMETRY_OPTOUT=1 mcr.microsoft.com/dotnet/sdk:8.0 dotnet /client/Client.dll ;;
terraform|tofu)
  run \
    -v "$f:/fixtures:ro" \
    -v "$t/providers:/opt/terraform/providers:ro" \
    -v "$t/bin/tofu:/usr/local/bin/tofu:ro" \
    -v "$t/bin/terraform:/usr/local/bin/terraform:ro" \
    -e TF_CLI_CONFIG_FILE=/fixtures/terraform/terraform.rc \
    -e CHECKPOINT_DISABLE=1 \
    -e TF_IN_AUTOMATION=1 python:3.12-bookworm sh /fixtures/azapi/check.sh "$1" ;;
go)
  run \
    -v "$t/go/storage-check:/client:ro" python:3.12-bookworm /client ;;
ans)
  if ! resources=$(jq -ers '
    select(length == 1) | .[0].proven.ansible | strings
    | select((gsub("\t"; " ") | split(" ") | map(select(length > 0)) | sort)
             == (["rg-gs-ansible", "gsansstore01", "gs-ans-vault01", "gs-ans-vnet01"] | sort))
  ' "$f/clients.lock.json"); then
    echo 'The Ansible resource list must contain each expected name exactly once.' >&2
    exit 1
  fi
  python_image=$(jq -er .images.ansible "$f/clients.lock.json")
  GSC_PROVE="$resources" run \
    -v "$t/ans:/setup:ro" \
    -v "$f:/fixtures:ro" "$python_image" bash /fixtures/ansible.sh ;;
pulumi)
  run \
    -v "$t/pulumi/cli:/cli:ro" \
    -v "$t/pulumi/plugins:/tmp/home/plugins:ro" \
    -v "$f:/fixtures:ro" \
    -e PULUMI_HOME=/tmp/home \
    -e PULUMI_CONFIG_PASSPHRASE='' \
    -e PULUMI_SKIP_UPDATE_CHECK=true python:3.12-bookworm sh /fixtures/pulumi/check.sh ;;
java)
  run \
    -v "$t/java/lib:/work/lib:ro" \
    -v "$f:/fixtures:ro" maven:3.9-eclipse-temurin-21 sh /fixtures/java/check.sh ;;
azd)
  run \
    -v "$t/bin/bicep:/tools/bicep:ro" \
    -v "$f/../azd-sample:/sample:ro" \
    -v "$f:/fixtures:ro" mcr.microsoft.com/azure-dev-cli-apps@sha256:8371cc00ddefe7ea5e36dd0a7b1fcc128bdfc302a5435e6cd7daf3e3f6d0bb35 bash /fixtures/azd.sh ;;
ps) bash "$f/powershell.sh" ;;
*) echo 'Choose js, net, go, java, ans, pulumi, terraform, tofu, azd or ps' >&2; exit 2 ;;
esac
