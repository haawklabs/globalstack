#!/usr/bin/env bash
# Stages the Ansible kit in <kit>/ans from the versions and hashes committed beside this script. Needs docker, curl and jq.
# With --pins it prints new contents for ansible-requirements.txt instead, as pip resolves them for the image and
# collection in clients.lock.json. It uses none of the old hashes.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
mkdir -p "${1:?Usage: prepare-ansible.sh <kit directory> [--pins]}"
kit=$(realpath "$1")/ans
# A kit is staged once, so nothing in it predates the checks below.
mkdir "$kit" "$kit/dist"

lock() { jq -er "$1" "$here/clients.lock.json"; }
image=$(lock .images.ansible)
archive="azure-azcollection-$(lock .collection.version).tar.gz"
[[ $image =~ @sha256:[0-9a-f]{64}$ ]]
hash=$(lock .collection.sha256)
[[ $hash =~ ^[0-9a-f]{64}$ ]]
curl --proto '=https' --proto-redir '=https' -fsSL --max-time 300 -o "$kit/dist/$archive" "$(lock .collection.url)"
echo "$hash  $kit/dist/$archive" | sha256sum -c - >&2

docker pull --quiet "$image" >&2
stage() {
  docker run --rm --pull never -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$kit:/setup" -v "$here/ansible-requirements.txt:/requirements.txt:ro" "$@"
}
tar -xzf "$kit/dist/$archive" -C "$kit/dist" requirements.txt
if [ "${2:-}" = --pins ]; then
  core=$(grep -o '^ansible-core==[^ ]*' "$here/ansible-requirements.txt")
  stage "$image" pip install --quiet --dry-run --ignore-installed --only-binary=:all: --report - "$core" -r /setup/dist/requirements.txt |
    jq -r --arg core "${core#*==}" --arg collection "$(lock .collection.version)" '
      "# ansible-core \($core) and the requirements.txt of azure.azcollection \($collection), resolved for CPython \(.environment.python_version) on Linux x86-64.",
      "# Every hash matches the file PyPI lists for that version.",
      (.install | sort_by(.metadata.name | ascii_downcase)[] |
        "\(.metadata.name)==\(.metadata.version) \\\n    --hash=sha256:\(.download_info.archive_info.hashes.sha256)")'
  exit
fi
stage "$image" pip download --quiet --require-hashes --only-binary=:all: -r /requirements.txt -d /setup/dist/wheels
# The lock must hold everything the collection asks for. This is found out before the long installation.
stage --network none "$image" pip install --quiet --dry-run --no-index --find-links /setup/dist/wheels -r /setup/dist/requirements.txt
stage --network none "$image" sh -ec '
  pip install --quiet --no-compile --no-index --find-links /setup/dist/wheels --require-hashes --only-binary=:all: --target /setup/lib -r /requirements.txt
  # Compiled on every processor. As with pip, a file that does not compile stays source.
  python -m compileall -qq -j 0 /setup/lib || true
  PYTHONPATH=/setup/lib python -m pip check
  PYTHONPATH=/setup/lib python /setup/lib/bin/ansible-galaxy collection install --offline "/setup/dist/$0" -p /setup/collections' "$archive"
