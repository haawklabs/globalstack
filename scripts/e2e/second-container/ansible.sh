#!/usr/bin/env bash
# Runs inside the client container. /setup is the kit from prepare-ansible.sh. An argument names one playbook to run.
set -euo pipefail
export PYTHONPATH=/setup/lib ANSIBLE_COLLECTIONS_PATH=/setup/collections
export AZURE_TENANT="$AZURE_TENANT_ID" AZURE_SECRET="$AZURE_CLIENT_SECRET" ANSIBLE_AZURE_AUTH_SOURCE=env
export ANSIBLE_LOCAL_TEMP=/tmp/ansible-local ANSIBLE_REMOTE_TEMP=/tmp/ansible-remote ANSIBLE_NOCOLOR=1
python -c 'import json, importlib.metadata as m
lock = json.load(open("/fixtures/clients.lock.json"))["collection"]
found = json.load(open("/setup/collections/ansible_collections/azure/azcollection/MANIFEST.json"))["collection_info"]["version"]
assert found == lock["version"], found
print("version: ansible-core " + m.version("ansible-core"))
print("version: azure.azcollection " + found)'
for playbook in ${1:-/fixtures/group.yml /fixtures/ansible.yml}; do
  python /setup/lib/bin/ansible-playbook "$playbook" | tee /tmp/play.log
  # A skipped step proves nothing, whatever the later steps report.
  grep -q ' skipped=0 ' /tmp/play.log || { echo "A step was skipped in $playbook" >&2; exit 1; }
done
