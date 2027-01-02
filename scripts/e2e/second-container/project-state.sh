# The direct reads use the emulator endpoint and the public local token.
project_read() {
  curl --max-time 10 --noproxy '*' -sS -o "$1" -w '%{http_code}' \
    -H 'Authorization: Bearer globalstack-local-token' "$GLOBALSTACK_ENDPOINT$2"
}

check_project() {
  local stage=$1 group path expected
  group="/subscriptions/$ARM_SUBSCRIPTION_ID/resourceGroups/rg-gsc-project"
  expected=200
  [[ $stage != absent ]] || expected=404
  for path in "$group?api-version=2022-09-01" \
    "$group/providers/Microsoft.Storage/storageAccounts/gscprojectstore01?api-version=2023-05-01" \
    "$group/providers/Microsoft.Network/virtualNetworks/gsc-project-net?api-version=2023-09-01"; do
    [[ $(project_read "$workspace/arm-response.json" "$path") = "$expected" ]] || {
      echo "Expected HTTP $expected for $path" >&2
      return 1
    }
    if [[ $expected = 200 && $path = "$group?"* ]]; then
      jq -e --arg stage "$stage" '.tags.stage == $stage' "$workspace/arm-response.json" >/dev/null || return 1
    fi
    if [[ $expected = 200 ]]; then
      jq -cS '{id, name, type, location, tags, sku, kind, addressSpace: .properties.addressSpace}' "$workspace/arm-response.json" || return 1
    fi
  done
}
