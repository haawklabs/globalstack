#!/bin/sh
set -eu
test "$HTTPS_PROXY" = http://globalstack:4770
test "$AZURE_SUBSCRIPTION_ID" = 00000000-0000-0000-0000-000000000000
export PATH=/cli:$PATH
cd "$(mktemp -d)"
cp /fixtures/pulumi/Pulumi.yaml .
mkdir state
echo "version: pulumi $(pulumi version)"
pulumi plugin ls --json >plugins.json
python -c 'import json
for p in json.load(open("plugins.json")):
    print("version:", p["name"], p["version"])'
pulumi login "file://$PWD/state"
pulumi stack init test
url="$GLOBALSTACK_ENDPOINT/subscriptions/$AZURE_SUBSCRIPTION_ID/resourcegroups/gs-pulumi?api-version=2022-09-01"
tag() {
  curl -H 'Authorization: Bearer globalstack-local-token' -fsS "$url" | python -c 'import json,sys; print(json.load(sys.stdin)["tags"]["stage"])'
}
pulumi up --yes
test "$(pulumi stack output groupName)" = gs-pulumi
test "$(tag)" = managed
curl -H 'Authorization: Bearer globalstack-local-token' -fsS -X PATCH -H 'Content-Type: application/json' -d '{"tags":{"stage":"external"}}' "$url" >/dev/null
test "$(tag)" = external
pulumi refresh --yes
pulumi preview --json >plan.json
python -c 'import json; assert any(step["op"]=="update" for step in json.load(open("plan.json"))["steps"])'
pulumi up --yes
test "$(tag)" = managed
pulumi preview --expect-no-changes
pulumi destroy --yes
test "$(curl -H 'Authorization: Bearer globalstack-local-token' -sS -o /dev/null -w '%{http_code}' "$url")" = 404
echo "rehearsal: completed"
