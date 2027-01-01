#!/usr/bin/env bash
# Runs inside the client container. /setup is the kit from prepare-ansible.sh. arm.py keeps each lifecycle in /tmp.
set -euo pipefail
umask 077
export PYTHONPATH=/setup/lib ANSIBLE_COLLECTIONS_PATH=/setup/collections
export ANSIBLE_DISPLAY_ARGS_TO_STDOUT=false ANSIBLE_LOCAL_TEMP=/tmp/ansible-local ANSIBLE_REMOTE_TEMP=/tmp/ansible-remote ANSIBLE_NOCOLOR=1
versions=$(python - <<'PYTHON'
import json
import re
from importlib.metadata import version
from pathlib import Path

manifest = Path("/setup/collections/ansible_collections/azure/azcollection/MANIFEST.json")
if not manifest.is_file():
    raise SystemExit("GSC_COLLECTION_MISSING")
lock = json.loads(Path("/fixtures/clients.lock.json").read_text())["collection"]
found = json.loads(manifest.read_text())["collection_info"]["version"]
if found != lock["version"]:
    raise SystemExit("GSC_COLLECTION_VERSION")
pinned = re.search(r"^ansible-core==(\S+)", Path("/fixtures/ansible-requirements.txt").read_text(), re.M)[1]
core = version("ansible-core")
if core != pinned:
    raise SystemExit("GSC_CORE_VERSION")
print(json.dumps({"core": core, "collection": found}))
PYTHON
)
printf '%s\n' "$versions"

export AZURE_TENANT="$AZURE_TENANT_ID" AZURE_SECRET="$AZURE_CLIENT_SECRET" ANSIBLE_AZURE_AUTH_SOURCE=env
set +e
python /setup/lib/bin/ansible-playbook /fixtures/ansible.yml 2>&1 | python /fixtures/ansible-output.py
statuses=("${PIPESTATUS[@]}")
set -e
if [ "${statuses[1]}" -eq 1 ] && [ "${statuses[0]}" -eq 0 ]; then
  echo GSC_STEP_SKIPPED >&2
  exit 1
fi
case "${statuses[*]}" in
  '0 0') ;;
  '2 2') exit 2 ;;
  *) exit 70 ;;
esac
