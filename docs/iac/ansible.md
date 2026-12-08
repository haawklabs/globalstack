# Ansible

A runner for Ansible exists and uses the `azure.azcollection` collection. It was not part of the beta run, so everything on this page beyond the runner's own sample is **not yet verified**.

| | |
|---|---|
| Platform | `azure-ansible-yaml` |
| Image | `ghcr.io/haawklabs/globalstack/azure-ansible-yaml:local` (ansible-core 2.21.6, `azure.azcollection` 3.21.0, Azure CLI) |
| Compose service | `runner` in `dist/platform-images/azure-ansible-yaml/docker-compose.yml` |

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

The sample creates the resource group with `azure_rm_resourcegroup` and the storage account with the generic `azure_rm_resource` module. Service-specific modules such as `azure_rm_storageaccount` are not yet verified.

## Run it

```bash
npm run render
cp -r dist/platform-images/azure-ansible-yaml/sample-task /absolute/path/to/my-project

LOCAL_TASK_PATH=/absolute/path/to/my-project \
  npm run smoke:platform-runners -- --platform=azure-ansible-yaml
```

See [IaC tools](README.md) for how runners work and where the reports are.
