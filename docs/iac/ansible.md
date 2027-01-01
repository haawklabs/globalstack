# Ansible

CI runs playbooks with the `azure.azcollection` collection against GlobalStack. A runner for Ansible also exists; it was not part of the beta run, and everything about the [runner](#how-the-runner-connects-ansible-to-the-emulator) beyond its own sample is **not yet verified**.

## What CI checks

The [Client checks](../../.github/workflows/client-checks.yml) workflow uses ansible-core 2.21.6 and `azure.azcollection` 4.3.0 on Python 3.13, Linux x86-64, weekly and before each release. The playbooks run in a container that can reach only the emulator, with TLS verification on.

| Module | Read with | What the resource is |
|---|---|---|
| `azure_rm_resourcegroup` | `azure_rm_resourcegroup_info` | A resource group |
| `azure_rm_storageaccount` | `azure_rm_storageaccount_info` | A `StorageV2`, `Standard_LRS` account |
| `azure_rm_keyvault` | `azure_rm_keyvault_info` | A `standard` vault without access policies |
| `azure_rm_virtualnetwork` | `azure_rm_virtualnetwork_info` | A network with one address prefix and no subnets |

For each resource, creating reports `changed` and the management API then shows it with its tag. The same task again reports no change. A new tag value reports `changed`, and the `_info` module returns it and reports no change. Under a `CanNotDelete` management lock, `state: absent` fails with `ScopeLocked` and the resource stays unchanged. Without the lock it reports `changed` and the resource is gone. A skipped step fails the check, and so does a step for which the emulator's record of requests does not show the module's own requests.

Deleting a vault keeps it recoverable, as on Azure, so its name stays taken. The playbook then purges it with a direct request. That is test cleanup: purging with the module (`is_purge_deleted: true`) is not checked.

Not checked: other modules, other options of these modules (for example blob containers, network rules, access policies, subnets and peerings), other versions, and the runner.

The [rehearsal instructions](../../scripts/e2e/second-container/README.md) run the same check with Docker on Linux.

## Connect your own playbook

Start from [Clients in another container](../evaluation/container-networking.md), which gives the emulator settings, the certificate and the proxy variables. The collection reads the certificate from `REQUESTS_CA_BUNDLE` and uses two variable names of its own for the local identity:

```bash
export AZURE_SECRET="$AZURE_CLIENT_SECRET" AZURE_TENANT="$AZURE_TENANT_ID" ANSIBLE_AZURE_AUTH_SOURCE=env
```

Use `auth_source: env` on each task.

## How the runner connects Ansible to the emulator

The Azure modules talk to `https://management.azure.com` and the Microsoft login hosts. Inside the runner container, the deploy stage maps those hostnames to a local TLS proxy that forwards to the emulator, the same way the [Pulumi runner](pulumi.md#how-the-runner-connects-pulumi-to-the-emulator) does. It sets the local service principal in `AZURE_CLIENT_ID`, `AZURE_SECRET`, `AZURE_TENANT` and `AZURE_SUBSCRIPTION_ID`, and `ANSIBLE_AZURE_AUTH_SOURCE=env`.

Your playbook stays ordinary Azure collection code. Use `auth_source: env` on each task.

## Project layout

```text
my-project/
  metadata.json                              optional
  ansible.cfg
  inventory.yml                              localhost with a local connection
  lib/playbook.yml
  globalstack/azuredeploy.json               copy from the rendered sample
  globalstack/azuredeploy.parameters.json    sets resourceGroupName and storageAccountName
```

The runner exports `GLOBALSTACK_RESOURCE_GROUP_NAME`, `GLOBALSTACK_STORAGE_ACCOUNT_NAME` and `GLOBALSTACK_LOCATION`. Read them in the playbook:

```yaml
- name: Example
  hosts: localhost
  gather_facts: false
  collections:
    - azure.azcollection
  vars:
    resource_group_name: "{{ lookup('env', 'GLOBALSTACK_RESOURCE_GROUP_NAME') }}"
    location: "{{ lookup('env', 'GLOBALSTACK_LOCATION') | default('eastus', true) }}"
  tasks:
    - name: Create resource group
      azure_rm_resourcegroup:
        name: "{{ resource_group_name }}"
        location: "{{ location }}"
        auth_source: env
```

Requirements the runner checks:

- `ansible-playbook --syntax-check` passes for `lib/playbook.yml` with `inventory.yml`.
- `resourceGroupName` in the parameters file starts with `rg-`.
- After the playbook runs, the resource group and the storage account with the exported names exist. The `provider-lifecycle` stage applies the storage account again through `azure_rm_resource` and reads it back.

The `destroy` stage deletes the resource group with `azure_rm_resourcegroup` and `force_delete_nonempty: true`.

The sample creates the resource group with `azure_rm_resourcegroup` and the storage account with the generic `azure_rm_resource` module. Service-specific modules such as `azure_rm_storageaccount` are checked [without the runner](#what-ci-checks), not in it.

## Run it

```bash
npm run render
cp -r dist/platform-images/azure-ansible-yaml/sample-task /absolute/path/to/my-project

LOCAL_TASK_PATH=/absolute/path/to/my-project \
  npm run smoke:platform-runners -- --platform=azure-ansible-yaml
```

See [IaC tools](README.md) for how runners work and where the reports are.

The client rehearsal checks four full ARM IDs and requires the recorded effects to
precede the independent state checks. It also verifies an empty sealed ARM inventory.
CI retains the tested commit, image and client versions, lifecycle request statuses,
isolation, cleanup and negative check results. The evidence excludes module results
and resource bodies.
