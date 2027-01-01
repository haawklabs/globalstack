#!/usr/bin/env bash
# Stages the Ansible kit in <kit>/ans from the versions and hashes committed beside this script. Needs docker, curl and jq.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
mkdir -p "${1:?Usage: prepare-ansible.sh <kit directory>}"
kit=$(realpath "$1")/ans
# A kit is staged once, so nothing in it predates the checks below.
mkdir "$kit" "$kit/dist"

lock() { jq -er "$1" "$here/clients.lock.json"; }
image=$(lock .images.ansible)
archive="azure-azcollection-$(lock .collection.version).tar.gz"
curl -fsSL -o "$kit/dist/$archive" "$(lock .collection.url)"
echo "$(lock .collection.sha256)  $kit/dist/$archive" | sha256sum -c -

docker pull --quiet "$image"
stage() {
  docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$kit:/setup" -v "$here/ansible-requirements.txt:/requirements.txt:ro" "$@"
}
stage "$image" pip download --quiet --require-hashes --only-binary=:all: -r /requirements.txt -d /setup/dist/wheels
stage --network none "$image" sh -ec '
  pip install --quiet --no-index --find-links /setup/dist/wheels --require-hashes --only-binary=:all: --target /setup/lib -r /requirements.txt
  PYTHONPATH=/setup/lib python -m pip check
  PYTHONPATH=/setup/lib python /setup/lib/bin/ansible-galaxy collection install --offline "/setup/dist/$0" -p /setup/collections
  # The lock must hold everything the collection asks for. Nothing can be fetched here.
  PYTHONPATH=/setup/lib pip install --quiet --dry-run --no-index -r /setup/collections/ansible_collections/azure/azcollection/requirements.txt' "$archive"
