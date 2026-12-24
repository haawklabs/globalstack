#!/bin/sh
# Runs inside the Terraform container: init from the filesystem mirror, then plan, apply, a plan without changes and destroy.
set -eu

arm() { curl -sS -o /dev/null -w '%{http_code}' -H 'authorization: Bearer globalstack-local-token' "$GLOBALSTACK_ENDPOINT$1"; }
group=/subscriptions/$ARM_SUBSCRIPTION_ID/resourceGroups/gsc-tf-rg
container=$group/providers/Microsoft.Storage/storageAccounts/gsctfstore01/blobServices/default/containers/data

mkdir -p /tmp/work && cp /fixtures/terraform/main.tf /tmp/work/ && cd /tmp/work
terraform version
terraform init -input=false -no-color
terraform plan -input=false -no-color -out=tfplan
terraform apply -input=false -no-color tfplan
[ "$(terraform output -raw blob_endpoint)" = "https://gsctfstore01.blob.core.windows.net/" ] || { echo "FAIL: unexpected blob endpoint" >&2; exit 1; }
[ "$(arm "$container?api-version=2023-05-01")" = 200 ] || { echo "FAIL: the container is not in the emulator" >&2; exit 1; }
terraform plan -input=false -no-color -detailed-exitcode
# An independent ARM change must be visible to the provider on refresh.
curl -fsS -o /dev/null -X PATCH -H 'authorization: Bearer globalstack-local-token' \
  -H 'content-type: application/json' -d '{"tags":{"stage":"drift"}}' \
  "$GLOBALSTACK_ENDPOINT$group?api-version=2022-12-01"
code=0
terraform plan -input=false -no-color -detailed-exitcode -out=repair || code=$?
[ "$code" = 2 ] || { echo "FAIL: expected a drift plan, got $code" >&2; exit 1; }
terraform apply -input=false -no-color repair
terraform plan -input=false -no-color -detailed-exitcode
terraform destroy -input=false -no-color -auto-approve
[ "$(arm "$group?api-version=2022-12-01")" = 404 ] || { echo "FAIL: the resource group is still there" >&2; exit 1; }
echo "ok: init, plan, apply, plan without changes, destroy"
