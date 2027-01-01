#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
lock=clients.lock.json
client=${1:?Usage: prepare.sh <client> <folder>}
kit=$(realpath -m "${2:?Supply a new kit directory}")
row=$(jq -ce --arg id "$client" '.clients[$id]' "$lock")
if [ "$client" = ans ]; then exec bash prepare-ansible.sh "$kit"; fi
images=$(jq -r --argjson row "$row" '.images as $pins | $row.images[] | $pins[.]' "$lock")
files=$(jq -r '.files[]' <<<"$row")
for image in $images; do
  [[ $image =~ @sha256:[0-9a-f]{64}$ ]] || { echo "Image pin required: $image" >&2; exit 1; }
done
for file in $files; do
  jq -e --arg key "$file" '.files[$key].sha256 | test("^[0-9a-f]{64}$")' "$lock" >/dev/null ||
    { echo "SHA-256 required for $file" >&2; exit 1; }
done
manifest=$(jq -r '.lock // empty' <<<"$row")
if [[ -n $manifest ]] && { [[ ! -s $manifest ]] || grep -Fxq '"TODO"' "$manifest"; }; then echo "Generate $manifest before preparing $client" >&2; exit 1; fi
mkdir "$kit"
mkdir "$kit/bin"
for image in $images; do docker pull --quiet "$image"; done
image() { jq -er --arg key "$1" '.images[$key]' "$lock"; }
download() {
  local key=$1 dest=$2
  curl --proto '=https' --proto-redir '=https' -fsSL --max-time 300 "$(jq -er --arg key "$key" '.files[$key].url' "$lock")" -o "$dest"
  printf '%s  %s\n' "$(jq -er --arg key "$key" '.files[$key].sha256' "$lock")" "$dest" | sha256sum -c -
}
# .NET keeps its locks in /tmp/.dotnet. It refuses the one that the image brings and one that its settings in HOME have made.
stage() { docker run --rm --pull never --tmpfs /tmp:exec -u "$(id -u):$(id -g)" -e HOME=/tmp/home -v "$kit:/kit" -v "$PWD:/fixtures:ro" "$@"; }
case "$client" in
azurerm|terraform|tofu)
  tool=terraform provider=azapi registry=registry.terraform.io/azure
  case "$client" in
    azurerm) provider=azurerm registry=registry.terraform.io/hashicorp ;;
    tofu) tool=tofu registry=registry.opentofu.org/azure ;;
  esac
  download "$tool" "$kit/tool.zip"
  unzip -p "$kit/tool.zip" "$tool" >"$kit/bin/$tool"
  chmod +x "$kit/bin/$tool"
  mkdir -p "$kit/providers/$registry/$provider"
  url=$(jq -er --arg key "$provider" '.files[$key].url' "$lock")
  download "$provider" "$kit/providers/$registry/$provider/${url##*/}" ;;
azd|bicep) file=bicep; [[ $client != azd ]] || file=azd-bicep; download "$file" "$kit/bin/bicep"; chmod +x "$kit/bin/bicep" ;;
pulumi)
  mkdir -p "$kit/pulumi/"{cli,plugins}
  download pulumi "$kit/pulumi.tar.gz"
  tar -xzf "$kit/pulumi.tar.gz" --strip-components=1 -C "$kit/pulumi/cli" --wildcards '*/pulumi'
  for plugin in azure-native yaml; do
    download "$plugin" "$kit/plugin.tar.gz"
    kind=resource; [[ $plugin != yaml ]] || kind=language
    url=$(jq -er --arg key "$plugin" '.files[$key].url' "$lock")
    directory=${url##*/}
    directory=${directory#pulumi-}
    destination="$kit/pulumi/plugins/${directory%-linux-amd64.tar.gz}"
    mkdir "$destination"
    tar -xzf "$kit/plugin.tar.gz" -C "$destination"
  done ;;
python)
  stage "$(image python)" pip download --disable-pip-version-check --require-hashes --only-binary=:all: -r "/fixtures/$manifest" -d /kit/wheels ;;
js)
  jq -e '.lockfileVersion == 3 and (.packages | length > 1 and
    all(to_entries[] | select(.key != "") | .value;
        (.resolved | startswith("https://registry.npmjs.org/")) and (.integrity | test("^sha512-[A-Za-z0-9+/=]+$"))))' "$manifest" >/dev/null
  cp javascript/{package.json,package-lock.json} "$kit/"
  stage "${GSC_EMULATOR_IMAGE:?Set the local emulator image}" npm ci --prefix /kit --ignore-scripts --no-audit --no-fund ;;
net)
  mkdir "$kit/net"
  cp dotnet/{Client.csproj,Program.cs,packages.lock.json} "$kit/net/"
  jq -e '.dependencies | .[] | (length > 0 and all(.[]; .contentHash | test("^[A-Za-z0-9+/=]+$")))' "$manifest" >/dev/null
  stage -e NUGET_PACKAGES=/kit/net/packages -e NuGetAudit=false "$(image net)" dotnet restore /kit/net/Client.csproj --locked-mode
  stage --network none -e NUGET_PACKAGES=/kit/net/packages "$(image net)" dotnet publish /kit/net/Client.csproj --no-restore -o /kit/net/out ;;
java)
  mkdir -p "$kit/java/lib"
  while read -r hash jar; do
    [[ $hash =~ ^[0-9a-f]{64}$ && $jar =~ ^([a-zA-Z0-9_+-][a-zA-Z0-9._+-]*/)+[a-zA-Z0-9._+-]+\.jar$ ]]
    basename=${jar##*/}
    [[ ! -e $kit/java/lib/$basename ]]
    curl --proto '=https' --proto-redir '=https' -fsSL --max-time 300 "https://repo.maven.apache.org/maven2/$jar" -o "$kit/java/lib/$basename"
    printf '%s  %s\n' "$hash" "$kit/java/lib/$basename" | sha256sum -c -
  done < "$manifest" ;;
go)
  mkdir "$kit/go"
  stage -e CGO_ENABLED=0 -e GOPATH=/tmp/go -e GOTOOLCHAIN=local -e GOSUMDB=off -w /fixtures/go "$(image go)" go build -mod=readonly -o /kit/go/storage-check . ;;
esac
