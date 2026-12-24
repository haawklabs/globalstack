#!/bin/sh
set -eu
case "$1" in terraform|tofu) tool=$1 ;; *) exit 2 ;; esac
export TF_VAR_subscription="$ARM_SUBSCRIPTION_ID"
group="$GLOBALSTACK_ENDPOINT/subscriptions/$ARM_SUBSCRIPTION_ID/resourceGroups/gs-azapi"
auth='Authorization: Bearer globalstack-local-token'
mkdir /tmp/project
cd /tmp/project
cp /fixtures/azapi/main.tf .
"$tool" init -no-color -input=false
"$tool" apply -auto-approve -no-color
"$tool" plan -no-color -detailed-exitcode
read_tag() {
  curl -fsS -H "$auth" "$group?api-version=2022-09-01" | python -c 'import json,sys; print(json.load(sys.stdin)["tags"]["stage"])'
}
test "$(read_tag)" = managed
curl -fsS -o /dev/null -H "$auth" -H 'Content-Type: application/json' -X PATCH -d '{"tags":{"stage":"drift"}}' "$group?api-version=2022-09-01"
test "$(read_tag)" = drift
code=0
"$tool" plan -out=repair -detailed-exitcode -no-color || code=$?
test "$code" = 2
"$tool" apply -no-color repair
test "$(read_tag)" = managed
"$tool" plan -no-color -detailed-exitcode
"$tool" destroy -no-color -auto-approve
test "$(curl -sS -o /dev/null -w '%{http_code}' -H "$auth" "$group?api-version=2022-09-01")" = 404
echo "ok: $tool repaired tag drift and removed the group"
