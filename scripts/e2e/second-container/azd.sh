#!/usr/bin/env bash
set -euo pipefail
test "$HTTPS_PROXY" = http://globalstack:4770
test "$AZURE_SUBSCRIPTION_ID" = 00000000-0000-0000-0000-000000000000
export AZD_CONFIG_DIR=/tmp/azd AZD_SKIP_UPDATE_CHECK=1 AZURE_DEV_COLLECT_TELEMETRY=no
mkdir -p "$AZD_CONFIG_DIR/bin"
cp /tools/bicep "$AZD_CONFIG_DIR/bin/bicep"
azd version | awk '/^azd version / { print "version: azd " $3 }'
"$AZD_CONFIG_DIR/bin/bicep" --version | awk '/^Bicep CLI version / { print "version: bicep " $4 }'
cp -r /sample /tmp/project
cd /tmp/project
azd auth login --client-id "$AZURE_CLIENT_ID" --client-secret "$AZURE_CLIENT_SECRET" --tenant-id "$AZURE_TENANT_ID"
azd env new smoke --subscription "$AZURE_SUBSCRIPTION_ID" --location eastus --no-prompt
azd up --no-prompt
account=$(azd env get-value AZURE_STORAGE_ACCOUNT)
test -n "$account"
group="$GLOBALSTACK_ENDPOINT/subscriptions/$AZURE_SUBSCRIPTION_ID/resourceGroups/rg-smoke"
auth='Authorization: Bearer globalstack-local-token'
curl -fsS -H "$auth" "$group/resources?api-version=2022-09-01" | grep -F "$account" >/dev/null
sed -i "s/param location string/param location string\nparam revision string = 'second'/;s/tags: { 'azd-env-name': environmentName }/tags: { 'azd-env-name': environmentName, revision: revision }/" infra/main.bicep
cp infra/main.bicep /tmp/valid.bicep
echo "param broken =" >>infra/main.bicep
if azd provision --no-prompt >/tmp/rejected.log 2>&1; then echo "Invalid Bicep was accepted" >&2; exit 1; fi
grep -q BCP /tmp/rejected.log
mv /tmp/valid.bicep infra/main.bicep
azd provision --no-prompt
test "$(azd env get-value AZURE_STORAGE_ACCOUNT)" = "$account"
curl -fsS -H "$auth" "$group?api-version=2022-09-01" | grep -Eq '"revision": *"second"'
azd down --force --purge --no-prompt
test "$(curl -sS -H "$auth" -o /dev/null -w '%{http_code}' "$group?api-version=2022-09-01")" = 404
echo "rehearsal: completed"
