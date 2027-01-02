#!/bin/sh
# Runs inside the Terraform container: init from the filesystem mirror, then plan, apply, a plan without changes and destroy.
set -eu
tool=${1:-terraform}
case "$tool" in terraform|tofu) ;; *) exit 2 ;; esac

arm() { curl -sS -o /dev/null -w '%{http_code}' -H 'authorization: Bearer globalstack-local-token' "$GLOBALSTACK_ENDPOINT$1"; }
group=/subscriptions/$ARM_SUBSCRIPTION_ID/resourceGroups/gsc-tf-rg
rule=$group/providers/Microsoft.ServiceBus/namespaces/gsctfbus01/topics/orders/subscriptions/audit/rules/all?api-version=2021-11-01
container=$group/providers/Microsoft.Storage/storageAccounts/gsctfstore01/blobServices/default/containers/data

mkdir -p /tmp/work && cp /fixtures/terraform/main.tf /tmp/work/ && cd /tmp/work
raw="$("$tool" version)"
version="$(echo "$raw" | grep -E '^(Terraform|OpenTofu) v')"
[ -n "$version" ] || { echo "FAIL: no Terraform version" >&2; exit 1; }
if [ "$tool" = terraform ]; then
  echo "version: $version"
else
  echo "version: tofu ${version#OpenTofu v}"
fi
"$tool" init -input=false -no-color
raw="$("$tool" version)"
if [ "$tool" = terraform ]; then
  provider="$(echo "$raw" | sed -n 's/^+ provider //p')"
  [ -n "$provider" ] || { echo "FAIL: no provider version" >&2; exit 1; }
  echo "version: $provider"
else
  "$tool" version -json | python -c 'import json, sys
for name, version in json.load(sys.stdin)["provider_selections"].items():
    print("version:", name.rsplit("/", 1)[-1], version)'
fi
"$tool" plan -input=false -no-color -out=tfplan
"$tool" apply -input=false -no-color tfplan
[ "$(arm "$rule")" = 200 ] || { echo "FAIL: missing subscription rule" >&2; exit 1; }
[ "$("$tool" output -raw blob_endpoint)" = "https://gsctfstore01.blob.core.windows.net/" ] || { echo "FAIL: unexpected blob endpoint" >&2; exit 1; }
[ "$(arm "$container?api-version=2023-05-01")" = 200 ] || { echo "FAIL: the container is not in the emulator" >&2; exit 1; }
"$tool" plan -input=false -no-color -detailed-exitcode
verify_stage_tag() {
  response="$(curl -fsS --max-time 30 --max-filesize 1048576 -H 'authorization: Bearer globalstack-local-token' "$GLOBALSTACK_ENDPOINT$group?api-version=2022-12-01")"
  printf '%s\n' "$response" |
    python -c 'import json, sys
if (json.load(sys.stdin).get("tags") or {}).get("stage") != sys.argv[1]:
    sys.exit("FAIL: ARM returned an unexpected stage tag")' "$1"
}
expected_stage=desired
if [ "$tool" = tofu ]; then
  "$tool" apply -input=false -no-color -auto-approve
  sed -i 's/stage = "desired"/stage = "updated"/' main.tf
  "$tool" apply -input=false -no-color -auto-approve
  expected_stage=updated
  verify_stage_tag "$expected_stage"
fi
# An independent ARM change must be visible to the provider on refresh.
curl -fsS -o /dev/null -X PATCH -H 'authorization: Bearer globalstack-local-token' \
  -H 'content-type: application/json' -d '{"tags":{"stage":"drift"}}' \
  "$GLOBALSTACK_ENDPOINT$group?api-version=2022-12-01"
code=0
"$tool" plan -input=false -no-color -detailed-exitcode -out=repair || code=$?
[ "$code" = 2 ] || { echo "FAIL: expected a drift plan, got $code" >&2; exit 1; }
"$tool" apply -input=false -no-color repair
verify_stage_tag "$expected_stage"
"$tool" plan -input=false -no-color -detailed-exitcode
# A lock made outside Terraform must stop the destroy. Without the lock it must finish.
lock="$GLOBALSTACK_ENDPOINT$group/providers/Microsoft.Authorization/locks/keep?api-version=2020-05-01"
curl -fsS -o /dev/null -X PUT -H 'authorization: Bearer globalstack-local-token' -H 'content-type: application/json' \
  -d '{"properties":{"level":"CanNotDelete"}}' "$lock"
if "$tool" destroy -input=false -no-color -auto-approve >/tmp/refused.log 2>&1; then echo "FAIL: destroy ignored the lock" >&2; exit 1; fi
grep -q ScopeLocked /tmp/refused.log || { cat /tmp/refused.log >&2; exit 1; }
[ "$(arm "$container?api-version=2023-05-01")" = 200 ] || { echo "FAIL: the locked container is gone" >&2; exit 1; }
curl -fsS -o /dev/null -X DELETE -H 'authorization: Bearer globalstack-local-token' "$lock"
"$tool" destroy -input=false -no-color -auto-approve
[ "$(arm "$rule")" = 404 ] || { echo "FAIL: subscription rule still exists" >&2; exit 1; }
[ "$(arm "$group?api-version=2022-12-01")" = 404 ] || { echo "FAIL: the resource group is still there" >&2; exit 1; }
if [ "$tool" = tofu ]; then
  for path in "$container?api-version=2023-05-01" \
    "$group/providers/Microsoft.Storage/storageAccounts/gsctfstore01?api-version=2023-05-01" \
    "$group/providers/Microsoft.ServiceBus/namespaces/gsctfbus01?api-version=2021-11-01"; do
    [ "$(arm "$path")" = 404 ]
  done
fi
echo "ok: init, plan, apply, plan without changes, drift repair, refused destroy, destroy"
echo "rehearsal: completed"
