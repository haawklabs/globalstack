#!/usr/bin/env bash
# Stages the Ansible kit in <kit>/ans from the versions and hashes committed beside this script. Needs docker, curl and jq.
# With --pins it prints new contents for ansible-requirements.txt instead, as pip resolves them for the image and
# collection in clients.lock.json. It uses none of the old hashes.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
mkdir -p "${1:?Usage: prepare-ansible.sh <kit directory> [--pins]}"
target=$(realpath "$1")/ans
read -r filesystem block capacity < <(stat -f -c '%T %S %b' "$(dirname "$target")")
if [[ $filesystem != tmpfs || ! $block =~ ^[0-9]+$ || ! $capacity =~ ^[0-9]+$ ]] ||
   (( block * capacity > 2147483648 )); then
  echo 'Preparation requires a tmpfs with at most 2 GiB of capacity.' >&2
  exit 70
fi
mount_options=$(findmnt -n -o OPTIONS -T "$(dirname "$target")") || exit 70
if [[ ,$mount_options, == *,noexec,* ]]; then
  echo 'The preparation filesystem must allow native Python imports.' >&2
  exit 70
fi
[ ! -e "$target" ] || { echo 'Preparation target already exists.' >&2; exit 1; }
source "$here/isolation.sh"
export GSC_DEADLINE=${GSC_DEADLINE:-$((EPOCHSECONDS + 720))}
kit=$(mktemp -d "${target}.XXXXXX")
owner="globalstack.rehearsal.prepare=${kit##*.}"
operations="$kit/operations"
set -m
cleanup() {
  local status=$?
  trap - EXIT
  trap '' TERM INT
  export GSC_CLEANUP_DEADLINE=${GSC_CLEANUP_DEADLINE:-$((EPOCHSECONDS + 30))}
  cancel_workers
  local failed=0
  cleanup_owned "$owner" || failed=1
  rm -rf "$kit" || failed=1
  if [ "$failed" -ne 0 ]; then
    echo "rehearsal: preparation cleanup failed. Preparation exit $status." >&2
    exit 70
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
chmod 755 "$kit"
mkdir "$kit/dist" "$operations"

lock() { jq -er "$1" "$here/clients.lock.json"; }
image=$(lock .images.ansible)
archive="azure-azcollection-$(lock .collection.version).tar.gz"
labels=(--label "$owner")
if [ -n "${GSC_BATCH_OWNER:-}" ]; then labels+=(--label "$GSC_BATCH_OWNER"); fi
pin_options=()
download_network=()
if [ -n "${GSC_PIN_SOURCE:-}" ]; then
  (ulimit -f 65536; cp "$GSC_PIN_SOURCE/$archive" "$kit/dist/$archive")
  download_network=(--network none -v "$GSC_PIN_SOURCE/wheels:/verified:ro")
  pin_options=(--no-index --find-links /verified)
else
  (ulimit -f 65536; curl --max-time 120 --connect-timeout 15 --max-filesize 67108864 -fsSL -o "$kit/dist/$archive" "$(lock .collection.url)")
fi
if ! echo "$(lock .collection.sha256)  $kit/dist/$archive" | sha256sum -c - >/dev/null 2>&1; then
  echo GSC_COLLECTION_CHECKSUM >&2
  exit 1
fi

[ -n "${GSC_PIN_SOURCE:-}" ] || docker_seconds=180 docker pull --quiet "$image" >&2
# The container's temporary files have a separate filesystem limit.
stage() {
  local limits=("${client_limits[@]}") status=0 pid
  limits[1]="$(id -u):$(id -g)"
  limits[4]=/tmp:rw,nosuid,nodev,size=768m,mode=1777
  # What the container writes to the kit and to /tmp counts as its memory, because both are tmpfs.
  limits[10]=3g limits[12]=3g
  docker_seconds=300 docker run --ulimit fsize=134217728:134217728 --rm --pull never "${labels[@]}" "${limits[@]}" -e HOME=/tmp -e PIP_NO_CACHE_DIR=1 \
    -v "$kit:/setup" -v "$here/ansible-requirements.txt:/requirements.txt:ro" "$@" &
  pid=$!
  wait "$pid" || status=$?
  if [ "$status" -ne 0 ]; then echo "Preparation container ended with $status." >&2; fi
  return "$status"
}

(ulimit -f 1024; tar -xOzf "$kit/dist/$archive" requirements.txt >"$kit/dist/requirements.txt") || exit 70
if [ "${2:-}" = --pins ]; then
  core=$(grep -o '^ansible-core==[^ ]*' "$here/ansible-requirements.txt")
  stage "$image" pip install --quiet --dry-run --ignore-installed --only-binary=:all: --report - "$core" -r /setup/dist/requirements.txt >"$kit/pins.json"
  jq -r --arg core "${core#*==}" --arg collection "$(lock .collection.version)" '
      "# ansible-core \($core) and the requirements.txt of azure.azcollection \($collection), resolved for CPython \(.environment.python_version) on Linux x86-64.",
      "# Every hash matches the file PyPI lists for that version.",
      (.install | sort_by(.metadata.name | ascii_downcase)[] |
        "\(.metadata.name)==\(.metadata.version) \\\n    --hash=sha256:\(.download_info.archive_info.hashes.sha256)")' "$kit/pins.json"
  exit
fi
stage "${download_network[@]}" "$image" pip download --quiet "${pin_options[@]}" --require-hashes --only-binary=:all: -r /requirements.txt -d /setup/dist/wheels
# The lock must hold everything the collection asks for. This is found out before the long installation.
stage --network none "$image" pip install --quiet --dry-run --no-index --find-links /setup/dist/wheels -r /setup/dist/requirements.txt
stage --network none "$image" sh -ec '
  # pip builds the whole target in its temporary folder first. On the same filesystem it then moves it.
  mkdir /setup/tmp
  TMPDIR=/setup/tmp pip install --quiet --no-compile --no-index --find-links /setup/dist/wheels --require-hashes --only-binary=:all: --target /setup/lib -r /requirements.txt
  rm -r /setup/tmp
  PYTHONPATH=/setup/lib python -c "from cryptography.hazmat.bindings import _rust"
  PYTHONPATH=/setup/lib python -m pip check
  PYTHONPATH=/setup/lib python /setup/lib/bin/ansible-galaxy collection install --offline "/setup/dist/$0" -p /setup/collections' "$archive"
cleanup_owned "$owner" || exit 70
rmdir "$operations"
mv -T "$kit" "$target"
echo "Prepared kit: $(du -sm "$target" | cut -f1) MiB of $((block * capacity / 1048576)) MiB."
trap - EXIT
