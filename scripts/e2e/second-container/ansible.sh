#!/bin/sh
# Runs inside the client container. /setup is the kit from prepare-ansible.sh.
set -eu
export PYTHONPATH=/setup/lib ANSIBLE_COLLECTIONS_PATH="${ANSIBLE_COLLECTIONS_PATH:-/setup/collections}"
export AZURE_TENANT="$AZURE_TENANT_ID" AZURE_SECRET="$AZURE_CLIENT_SECRET" ANSIBLE_AZURE_AUTH_SOURCE=env
export ANSIBLE_LOCAL_TEMP=/tmp/ansible-local ANSIBLE_REMOTE_TEMP=/tmp/ansible-remote ANSIBLE_NOCOLOR=1
bin=/setup/lib/bin
playbook=${1:-}
python -c 'import json, importlib.metadata as m
lock = json.load(open("/fixtures/clients.lock.json"))["collection"]
found = json.load(open("/setup/collections/ansible_collections/azure/azcollection/MANIFEST.json"))["collection_info"]["version"]
assert found == lock["version"], found
print("version: ansible-core " + m.version("ansible-core"))
print("version: azure.azcollection " + found)'
if [ -n "$playbook" ]; then
  exec python $bin/ansible-playbook "$playbook"
fi
python $bin/ansible-playbook --syntax-check /fixtures/group.yml /fixtures/ansible.yml
python $bin/ansible-playbook /fixtures/group.yml
python $bin/ansible-playbook /fixtures/ansible.yml
