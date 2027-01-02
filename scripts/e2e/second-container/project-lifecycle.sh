#!/usr/bin/env bash
set -euo pipefail

fixtures=$(cd "$(dirname "$0")" && pwd)
source "$fixtures/project-state.sh"
umask 077

client=$1
kit=$2
workspace=$(mktemp -d)
trap 'rm -rf "$workspace"' EXIT
export HOME="$workspace/home"
mkdir "$HOME"
export GLOBALSTACK_WORK_DIR="$workspace/work" GLOBALSTACK_REPORT_DIR="$workspace/reports"
export LOCAL_TASK_PATH="$workspace/project" PIPELINE_STAGE_SCOPE=full
export PULUMI_HOME="$HOME/.pulumi" PULUMI_CONFIG_PASSPHRASE="" PULUMI_SKIP_UPDATE_CHECK=true
export PULUMI_DISABLE_AUTOMATIC_PLUGIN_ACQUISITION=true NO_COLOR=1
export ANSIBLE_NOCOLOR=1
echo 'rehearsal: started'

runner() {
  # The runner supplies its own local TLS proxy and trust settings.
  env -u HTTPS_PROXY -u HTTP_PROXY -u ALL_PROXY -u REQUESTS_CA_BUNDLE -u SSL_CERT_FILE -u NODE_EXTRA_CA_CERTS \
    GLOBALSTACK_AZURE_HOST=globalstack PIPELINE_STAGES="$1" /entrypoint.sh
}

case "$client" in
  arm-runner)
    export PLATFORM_ID=azure-arm-json
    mkdir -p "$LOCAL_TASK_PATH/lib"
    az version --query '"azure-cli"' -o tsv | sed 's/^/version: azure-cli /'
    project=lib/azuredeploy.parameters.json
    ;;
  pulumi-py-runner|pulumi-yaml-runner|pulumi-host)
    if [[ $client = pulumi-py-runner ]]; then
      export PLATFORM_ID=azure-pulumi-py PIP_NO_INDEX=1 PIP_FIND_LINKS="$kit/wheels" PIP_REQUIRE_HASHES=1
      cp -R "$fixtures/projects/pulumi-python" "$LOCAL_TASK_PATH"
      project=lib/stack.py
    else
      export PLATFORM_ID=azure-pulumi-yaml
      cp -R "$fixtures/projects/pulumi-yaml" "$LOCAL_TASK_PATH"
      project=Pulumi.yaml
    fi
    if [[ $client = pulumi-host ]]; then export PATH="$kit/pulumi/cli:$PATH"; fi
    mkdir -p "$PULUMI_HOME"
    ln -s "$kit/pulumi/plugins" "$PULUMI_HOME/plugins"
    echo "version: pulumi $(pulumi version)"
    pulumi plugin ls --json | jq -r '.[] | "version: \(.name) \(.version)"'
    ;;
  ansible-runner|ansible-host)
    if [[ $client = ansible-host ]]; then
      export PYTHONPATH="$kit/ans/lib" ANSIBLE_COLLECTIONS_PATH="$kit/ans/collections"
      export AZURE_TENANT="$AZURE_TENANT_ID" AZURE_SECRET="$AZURE_CLIENT_SECRET" ANSIBLE_AZURE_AUTH_SOURCE=env
      export PATH="$kit/python/bin:$PATH" LD_LIBRARY_PATH="$kit/python/lib"
      mkdir "$workspace/bin"
      printf '#!/bin/bash\nexec python3 %q "$@"\n' "$kit/ans/lib/bin/ansible-playbook" > "$workspace/bin/ansible-playbook"
      chmod +x "$workspace/bin/ansible-playbook"
      export PATH="$workspace/bin:$PATH"
    fi
    python3 -c 'from importlib.metadata import version; print("version: ansible-core", version("ansible-core"))'
    jq -r '"version: azure.azcollection " + .collection_info.version' \
      "$ANSIBLE_COLLECTIONS_PATH/ansible_collections/azure/azcollection/MANIFEST.json"
    cp -R "$fixtures/projects/ansible" "$LOCAL_TASK_PATH"
    project=lib/playbook.yml
    ;;
  *) exit 2 ;;
esac

case "$client" in
  *-runner)
    contract=globalstack
    [[ $client != arm-runner ]] || contract=lib
    mkdir -p "$LOCAL_TASK_PATH/$contract"
    cp "$fixtures/projects/template.json" "$LOCAL_TASK_PATH/$contract/azuredeploy.json"
    cp "$fixtures/projects/parameters.json" "$LOCAL_TASK_PATH/$contract/azuredeploy.parameters.json"
    runner 'build lint unit-tests'
    cd "$GLOBALSTACK_WORK_DIR/$PLATFORM_ID"
    if [[ $client = pulumi-*-runner ]]; then
      mkdir .pulumi-home
      ln -s "$kit/pulumi/plugins" .pulumi-home/plugins
      export PULUMI_HOME="$PWD/.pulumi-home"
    fi
    apply() { runner deploy; }
    first_apply() { runner 'deploy provider-lifecycle integration-tests'; }
    destroy() { runner destroy; }
    ;;
  pulumi-host)
    cd "$LOCAL_TASK_PATH"
    mkdir state
    pulumi login "file://$PWD/state"
    pulumi stack init test --non-interactive
    pulumi config set azure-native:disableInstanceDiscovery true
    apply() { pulumi up --non-interactive --yes "$@"; }
    destroy() { pulumi destroy --non-interactive --yes; }
    ;;
  ansible-host)
    cd "$LOCAL_TASK_PATH"
    apply() { ansible-playbook -i inventory.yml lib/playbook.yml "$@"; }
    destroy() { apply -e project_state=absent; }
    ;;
esac

check_project absent
if [[ $client = *-runner ]]; then first_apply; else apply; fi
check_project initial > "$workspace/initial.jsonl"
repeat_apply() {
  case "$client" in
    pulumi-host) apply --expect-no-changes ;;
    pulumi-*-runner) GLOBALSTACK_PULUMI_EXPECT_NO_CHANGES=1 apply ;;
    *) apply ;;
  esac
}
repeat_apply > "$workspace/repeat.log" 2>&1 || { cat "$workspace/repeat.log" >&2; exit 1; }
case "$client" in
  pulumi-host) repeat="$workspace/repeat.log" ;;
  pulumi-*-runner) repeat="$GLOBALSTACK_REPORT_DIR/native-stdout.log" ;;
  ansible-host) grep -Eq '^localhost +: .* changed=0 +unreachable=0 +failed=0 +skipped=0 ' "$workspace/repeat.log" ;;
  ansible-runner) grep -Eq '^localhost +: .* changed=0 +unreachable=0 +failed=0 +skipped=0 ' "$GLOBALSTACK_REPORT_DIR/native-stdout.log" ;;
esac
if [[ $client = pulumi-* ]]; then
  grep -Eq '^ +[1-9][0-9]* unchanged *$' "$repeat"
  if grep -Eq '^ +[0-9]+ (to |)(create|update|delete|replace|import)' "$repeat"; then
    echo 'Pulumi changed resources on the repeated apply.' >&2
    exit 1
  fi
fi
check_project initial > "$workspace/repeated.jsonl"
cmp "$workspace/initial.jsonl" "$workspace/repeated.jsonl"
case "$client" in
  arm-runner) jq '.parameters.stage.value = "updated"' "$project" > "$workspace/update"; mv "$workspace/update" "$project" ;;
  *) sed -i 's/stage: initial/stage: updated/;s/"stage": "initial"/"stage": "updated"/' "$project" ;;
esac
apply
check_project updated > "$workspace/updated.jsonl"
jq -cS 'del(.tags.stage)' "$workspace/initial.jsonl" > "$workspace/before.jsonl"
jq -cS 'del(.tags.stage)' "$workspace/updated.jsonl" > "$workspace/after.jsonl"
cmp "$workspace/before.jsonl" "$workspace/after.jsonl"
if [[ $client = pulumi-py-runner ]]; then
  python3 -c 'from importlib.metadata import version
print("version: pulumi Python", version("pulumi"))
print("version: azure-native Python", version("pulumi-azure-native"))'
fi
destroy
check_project absent
if [[ $client = arm-runner ]]; then
  deployment="/subscriptions/$ARM_SUBSCRIPTION_ID/providers/Microsoft.Resources/deployments/azure-arm-json-runner-smoke?api-version=2022-09-01"
  [[ $(project_read "$workspace/arm-response.json" "$deployment") = 404 ]]
fi
echo 'rehearsal: completed'
