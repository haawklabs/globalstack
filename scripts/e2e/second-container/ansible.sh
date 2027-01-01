#!/usr/bin/env bash
# Runs inside the client container. /setup is the kit from prepare-ansible.sh. arm.py records each lifecycle step in /tmp.
set -euo pipefail
export PYTHONPATH=/setup/lib ANSIBLE_COLLECTIONS_PATH=/setup/collections
export AZURE_TENANT="$AZURE_TENANT_ID" AZURE_SECRET="$AZURE_CLIENT_SECRET" ANSIBLE_AZURE_AUTH_SOURCE=env
export ANSIBLE_LOCAL_TEMP=/tmp/ansible-local ANSIBLE_REMOTE_TEMP=/tmp/ansible-remote ANSIBLE_NOCOLOR=1
python -c 'import json, re, importlib.metadata as m
lock = json.load(open("/fixtures/clients.lock.json"))["collection"]
found = json.load(open("/setup/collections/ansible_collections/azure/azcollection/MANIFEST.json"))["collection_info"]["version"]
assert found == lock["version"], found
pinned = re.search(r"^ansible-core==(\S+)", open("/fixtures/ansible-requirements.txt").read(), re.M)[1]
assert m.version("ansible-core") == pinned, m.version("ansible-core")
print("version: ansible-core " + m.version("ansible-core"))
print("version: azure.azcollection " + found)'
python /setup/lib/bin/ansible-playbook /fixtures/ansible.yml 2>&1 | tee /tmp/play.log
# A skipped step proves nothing, and neither does a lifecycle that was left out or stopped halfway.
grep -Eq '^localhost +: ok=[0-9]+ .* skipped=0 ' /tmp/play.log || { echo "A step was skipped." >&2; exit 1; }
python /fixtures/arm.py complete rg-gs-ansible gsansstore01 gs-ans-vault01 gs-ans-vnet01
