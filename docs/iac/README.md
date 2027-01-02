# IaC tools

GlobalStack accepts infrastructure deployments in two ways:

1. **Direct requests to the management API.** Anything that can send ARM REST calls over plain HTTP with a bearer token works against `http://127.0.0.1:4770`. This covers `curl`, compiled Bicep, ARM templates and `az rest`.
2. **Runner containers.** Terraform, OpenTofu, Pulumi and Ansible expect an HTTPS management endpoint and an Azure login flow. Each runner image contains the tool, a local TLS proxy and the local identity, and runs your project against an emulator container on the same network.

## Supported tools

| Tool | Page | Runner platform | What is supported | Beta and CI evidence |
|---|---|---|---|---|
| ARM templates (JSON) | [arm-templates.md](arm-templates.md) | `azure-arm-json` | Deployments through the ARM REST API | Direct REST passed. Matrix row `arm-runner`. |
| Bicep | [bicep.md](bicep.md) | `azure-bicep` | Azure CLI group deployments and previews with Bicep or compiled JSON | Yes |
| Azure CLI | [azure-cli.md](azure-cli.md) | `azure-cli-rest` | Ordinary commands with a registered cloud (`--tls`) and `az rest`. Coverage varies by command. | Yes (REST runner) |
| Azure PowerShell | [azure-powershell.md](azure-powershell.md) | `azure-powershell` | Registered environment (`--tls` and a non-zero tenant ID) for group, storage and Key Vault cmdlets | Smoke script: yes. Runner: yes |
| Azure Developer CLI | [azd.md](azd.md) | `azure-azd` | Proxy for Azure hostnames (`--proxy`); `azd up`, `provision` and `down` with Bicep | Smoke script: yes. Runner: yes |
| Terraform | [terraform.md](terraform.md) | `azure-terraform-hcl` | AzAPI in the runner and `azurerm` outside it | Yes (AzAPI) |
| OpenTofu | [opentofu.md](opentofu.md) | `azure-opentofu-hcl` | AzAPI in the runner. The matrix also exercises AzureRM in a client container and AzAPI on Linux. | AzAPI passed. Matrix rows `tofu-azurerm` and `tofu-host`. |
| Pulumi | [pulumi.md](pulumi.md) | `azure-pulumi-ts`, `azure-pulumi-py`, `azure-pulumi-yaml` | Azure Native provider | TypeScript passed. Matrix rows `pulumi-py-runner`, `pulumi-yaml-runner` and `pulumi-host`. |
| Ansible | [ansible.md](ansible.md) | `azure-ansible-yaml` | `azure.azcollection` modules | Matrix rows `ans`, `ansible-runner` and `ansible-host`. |

The last column includes the beta run from 2026-12-07 and rows in the Client checks workflow. For a matrix row, use the `client-results` artifact from the workflow for the revision you want to check. It records tool versions and the result. A row listed here identifies a check. A passing run shows that the listed resources deploy; it does not show that every resource type or provider feature works. What each service supports is in [Services](../services/README.md).

## How the runners work

A runner is one container that executes a fixed sequence of stages against an emulator container:

1. `build`: copy your project to a work directory and check it with the tool (compile, validate or syntax check).
2. `lint`: check the structure of the deployment files.
3. `unit-tests`: check naming rules and run your own unit test command if you defined one.
4. `deploy`: deploy with the tool.
5. `provider-lifecycle`: deploy again, read back, and for Terraform, OpenTofu and Pulumi also refresh, detect drift and reconcile.
6. `integration-tests`: read the deployed resource group and outputs, then run your own integration test command if you defined one.
7. `destroy`: remove what was deployed.

The run ends with the resources destroyed and both containers stopped. A runner checks a project from start to finish; it is not a way to keep a deployed stack running. For a long-running emulator, use `npx globalstack start` and the direct request path.

### Prerequisites

- Docker with Compose v2.
- Node.js 22.23 or newer and `npm ci` in the checkout.
- Disk space. In one local build the emulator image was about 0.4 GB and each runner image between 1.7 and 2.2 GB.

No tool needs to be installed on the host. Terraform, OpenTofu, Pulumi, Ansible, Bicep and the Azure CLI are inside the runner images.

### Run a runner with its sample project

```bash
npm run smoke:platform-runners -- --platform=azure-bicep
```

This command:

1. Renders the runner files into `dist/platform-images/<platform>/` (Dockerfile, `docker-compose.yml`, `sample-task/`, `platform.json`).
2. Builds `ghcr.io/haawklabs/globalstack/azure-emulator:local` and the runner image if they are missing.
3. Starts the Compose project in that directory, with the `runner` service sharing the network of the `globalstack-azure` service.
4. Runs all seven stages, then stops and removes the containers.

`--platform` takes one platform or a comma-separated list. Without it, every platform runs in turn.

Results:

| Path | Content |
|---|---|
| `dist/platform-lifecycle-smoke-results.json` | Pass or fail per platform |
| `dist/platform-images/<platform>/reports/stage-<stage>.json` | Result of each stage |
| `dist/platform-images/<platform>/reports/deployment-response.json` | The deployment as the emulator returned it |
| `dist/platform-images/<platform>/reports/native-stdout.log`, `native-stderr.log` | Output of the tool (not written by the Bicep and ARM template runners) |

Reports are deleted at the start of each run. Copy them first if you need to keep them.

### Run a runner with your own project

Set `LOCAL_TASK_PATH` to the absolute path of your project directory:

```bash
LOCAL_TASK_PATH=/absolute/path/to/my-project \
  npm run smoke:platform-runners -- --platform=azure-bicep
```

The directory is mounted read-only at `/workspace/task`. The runner copies it to a work directory before it changes anything.

Use an absolute path. Compose resolves a relative path against `dist/platform-images/<platform>/`, not against your shell's directory.

Your project must follow the layout that the runner for that tool checks. Each tool page lists it. The quickest start is to copy the rendered sample and edit it:

```bash
npm run render
cp -r dist/platform-images/azure-bicep/sample-task /absolute/path/to/my-project
```

### Rules every project must meet

- The parameters file must have a `resourceGroupName` value that starts with `rg-`. The runner reads the group by that name after the deployment and deletes it in the `destroy` stage.
- The runner passes the location in `AZURE_LOCATION`, which defaults to `eastus`. The Bicep runner fails if the `location` parameter has a different value.
- For every tool except Bicep and ARM templates, the project also needs a `globalstack/` directory with `azuredeploy.json` and `azuredeploy.parameters.json`. The runner reads `resourceGroupName` and `storageAccountName` from the parameters file and passes them to your project (see each tool page). The template file must be valid JSON with at least one resource. Copy both files from the rendered sample and change the names.

### Optional `metadata.json`

A `metadata.json` file in the project root can set two things.

Which backend to target:

```json
{ "provider": "GlobalStack" }
```

`GlobalStack` is the default. `Azure` sends the same project to real Azure at `https://management.azure.com`. That needs real credentials and a real `ARM_SUBSCRIPTION_ID`, and it creates real resources that cost money.

Your own test commands for the `unit-tests` and `integration-tests` stages:

```json
{
  "provider": "GlobalStack",
  "stageCommands": {
    "integration-tests": "bash test/check.sh"
  }
}
```

The command runs with `bash` in the work directory. It can read `AZURE_ENDPOINT_URL`, `ARM_SUBSCRIPTION_ID`, `AZURE_DEPLOYMENT_RESPONSE_PATH`, `AZURE_DEPLOYMENT_OUTPUTS_PATH` and `AZURE_ACCESS_TOKEN_PATH` (a JSON file whose `access_token` field holds the bearer token). Its output goes to `reports/<stage>-task-stdout.log` and `reports/<stage>-task-stderr.log`.

### Variables for runner runs

| Variable | Default | Effect |
|---|---|---|
| `LOCAL_TASK_PATH` | The rendered `sample-task` | Project directory to mount into the runner |
| `PIPELINE_STAGE_SCOPE` | `full` through `npm run smoke:platform-runners`; `local-only` when you call `docker compose` yourself | `local-only` prints tool versions and exits without deploying |
| `GLOBALSTACK_ARM_HOST_PORT` | `4770` | Host port that the emulator container publishes. `0` picks a free port |
| `GLOBALSTACK_IMAGE_BUILD_STRATEGY` | `auto` | `auto` builds missing images, `build` always builds, `reuse` fails if an image is missing |
| `GLOBALSTACK_AZURE_IMAGE` | `ghcr.io/haawklabs/globalstack/azure-emulator:local` | Emulator image to use. Must already exist locally |
| `GLOBALSTACK_RUNNER_IMAGE` | `globalstack/<platform>:local` | Runner image to use. Must already exist locally |
| `AZURE_LOCATION` | `eastus` | Location passed to the project |
| `COMPOSE_PROJECT_NAME` | The directory name | Set it to keep network and runner container names apart between runs |

Two limits to know:

- The emulator container has a fixed name, `globalstack-<platform>-azure`. Two checkouts cannot run the same platform at the same time, even with different `COMPOSE_PROJECT_NAME` values.
- `npm run build:images` always tags images as `:local`. Building in a second checkout replaces the images the first one uses.

## Without a runner

For the direct path, start the emulator and use the fixed local token:

```bash
npx globalstack start
eval "$(npx globalstack env)"
```

`globalstack env` exports `ARM_ENDPOINT`, `ARM_SUBSCRIPTION_ID`, `ARM_TENANT_ID`, `ARM_CLIENT_ID`, `ARM_CLIENT_SECRET`, `AZURE_ACCESS_TOKEN` and related variables. The default management endpoint uses HTTP. For HTTPS, start with `--tls` and follow the setup on the relevant tool page.
