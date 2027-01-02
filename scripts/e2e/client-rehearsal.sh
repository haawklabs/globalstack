#!/bin/bash
# From a clean checkout, follow the staging instructions in second-container/README.md.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${GSC_EMULATOR_IMAGE:?Build and select a local emulator image}"
t=$(realpath "${GSC_CLIENT_KIT:?Set the prepared client directory}")
f=$PWD/scripts/e2e/second-container
run(){ bash scripts/e2e/second-container-clients.sh --client "$@"; }
image() { jq -er --arg key "$1" '.images[$key] | select(test("@sha256:[0-9a-f]{64}$"))' "$f/clients.lock.json"; }
case "${1:-}" in
az|arm)
  runtime=$(image az)
  run -v "$f:/fixtures:ro" "$runtime" sh /fixtures/azure-cli.sh "$1" ;;
bicep)
  GSC_AZ_IMAGE=$(image az)
  GSC_BICEP_IMAGE=$(image bicep)
  export GSC_AZ_IMAGE GSC_BICEP_IMAGE
  bash scripts/e2e/second-container-clients.sh --bicep "$t/bin/bicep" ;;
azurerm|tofu-azurerm)
  runtime=$(image python)
  tool=terraform
  [[ $1 != tofu-azurerm ]] || tool=tofu
  run -v "$f:/fixtures:ro" -v "$t/providers:/opt/terraform/providers:ro" \
    -v "$t/bin/$tool:/usr/local/bin/$tool:ro" -e TF_CLI_CONFIG_FILE=/fixtures/terraform/terraform.rc \
    -e CHECKPOINT_DISABLE=1 -e TF_IN_AUTOMATION=1 "$runtime" sh /fixtures/terraform.sh "$tool" ;;
python)
  runtime=$(image python)
  run -v "$f:/fixtures:ro" -v "$t/wheels:/wheels:ro" "$runtime" sh -ec '
    pip install --quiet --disable-pip-version-check --root-user-action=ignore --no-index --find-links /wheels \
      --require-hashes --only-binary=:all: -r /fixtures/python/requirements.txt
    python /fixtures/python-sdk.py' ;;
js)
  run -u 0 \
    -v "$t/node_modules:/sample/node_modules:ro" \
    -v "$f/javascript-sdk.mjs:/sample/run.mjs:ro" "$GSC_EMULATOR_IMAGE" node /sample/run.mjs ;;
net)
  runtime=$(image net)
  run \
    -v "$t/net/out:/client:ro" \
    -e DOTNET_CLI_TELEMETRY_OPTOUT=1 "$runtime" dotnet /client/Client.dll ;;
terraform|tofu)
  runtime=$(image python)
  run \
    -v "$f:/fixtures:ro" \
    -v "$t/providers:/opt/terraform/providers:ro" \
    -v "$t/bin/$1:/usr/local/bin/$1:ro" \
    -e TF_CLI_CONFIG_FILE=/fixtures/terraform/terraform.rc \
    -e CHECKPOINT_DISABLE=1 \
    -e TF_IN_AUTOMATION=1 "$runtime" sh /fixtures/azapi/check.sh "$1" ;;
go)
  runtime=$(image python)
  run \
    -v "$t/go/storage-check:/client:ro" "$runtime" /client ;;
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
  runtime=$(image python)
  run \
    -v "$t/pulumi/cli:/cli:ro" \
    -v "$t/pulumi/plugins:/tmp/home/plugins:ro" \
    -v "$f:/fixtures:ro" \
    -e PULUMI_HOME=/tmp/home \
    -e PULUMI_CONFIG_PASSPHRASE='' \
    -e PULUMI_SKIP_UPDATE_CHECK=true "$runtime" sh /fixtures/pulumi/check.sh ;;
java)
  runtime=$(image java)
  run \
    -v "$t/java/lib:/work/lib:ro" \
    -v "$f:/fixtures:ro" "$runtime" sh /fixtures/java/check.sh ;;
azd)
  runtime=$(image azd)
  run \
    -v "$t/bin/bicep:/tools/bicep:ro" \
    -v "$f/../azd-sample:/sample:ro" \
    -v "$f:/fixtures:ro" "$runtime" bash /fixtures/azd.sh ;;
arm-runner|ansible-runner|pulumi-py-runner|pulumi-yaml-runner)
  run --cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges \
    -v "$f:/fixtures:ro" -v "$t:/kit:ro" \
    --entrypoint bash "gsc-runner:$1" /fixtures/project-lifecycle.sh "$1" /kit ;;
tofu-host|pulumi-host|ansible-host)
  bash "$f/host.sh" "$1" "$t" ;;
ps) GS_POWERSHELL_IMAGE=$(image ps) bash "$f/powershell.sh" ;;
*) echo 'Unknown client. See clients.lock.json.' >&2; exit 2 ;;
esac
