<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/svg/lockup-horizontal-for-dark-bg.svg">
    <img src="docs/brand/svg/lockup-horizontal-for-light-bg.svg" alt="GlobalStack" width="420">
  </picture>
</h1>

[![CI](https://github.com/haawklabs/globalstack/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/haawklabs/globalstack/actions/workflows/ci.yml)

GlobalStack is an open source local cloud emulator, starting with Azure. It runs on your machine and is built for testing infrastructure code and evaluating AI agents, with role checks, fault injection and built-in grading.

Deploy infrastructure with Azure CLI, Bicep or Terraform, test applications against local services, and inspect the results without an Azure account.

Support varies by service and operation. Some resources run locally, while others provide management APIs only.

## What works

| Tool | Local workflows |
|---|---|
| [Azure CLI](docs/iac/azure-cli.md) | Run selected `az` commands through a registered local cloud or use `az rest`. |
| [Azure PowerShell](docs/iac/azure-powershell.md) | Run `Az` cmdlets against a registered environment. |
| [Bicep](docs/iac/bicep.md) and [ARM templates](docs/iac/arm-templates.md) | Compile Bicep locally, or use ARM JSON directly. Preview (`what-if`) shows what an incremental deployment would change. Client checks include an ARM runner project. |
| [Terraform](docs/iac/terraform.md) and [OpenTofu](docs/iac/opentofu.md) | Use AzAPI through either runner. Client checks include AzureRM with both tools and AzAPI with OpenTofu on a Linux host. |
| [Ansible](docs/iac/ansible.md) | Use `azure.azcollection` through the proxy. Client checks include a runner project and a Linux host project with version 4.3.0. |
| [Pulumi](docs/iac/pulumi.md) | Use the Azure Native provider. The TypeScript runner passed the beta run. Client checks include the Python and YAML runners and YAML on a Linux host. |
| [Azure Developer CLI](docs/iac/azd.md) | Run `azd up`, `azd provision` and `azd down` through the proxy. |
| [GitHub Actions](docs/ci/github-actions.md) | Start GlobalStack in a job with the setup action. |
| [Azure SDKs](docs/evaluation/second-container-clients.md) | Call selected management and service APIs through local endpoints or a proxy. |

What runs locally, besides the management APIs:

| Area | Services |
|---|---|
| Storage | Blob, Queue and Table Storage |
| Apps and compute | Static Web Apps. Functions run in a local image with Docker workloads, or in a Functions host that you start. App Service, Container Apps, Kubernetes, Container Instances and Linux VMs need Docker workloads. |
| Databases | Cosmos DB for NoSQL, PostgreSQL and MySQL, each with a database server that you supply |
| Messaging and events | Event Grid and IoT Hub. Service Bus and Event Hubs run in Microsoft's emulators when you turn them on. |
| Identity and security | Key Vault, managed identities, Entra ID sign-in, Microsoft Graph, role checks and Azure Policy |
| APIs and configuration | API Management, Front Door and CDN, and App Configuration |
| Workflows | Logic Apps and Data Factory runs, started through the management API |
| Monitoring | Application Insights and Log Analytics |
| AI | Azure OpenAI and AI Content Safety with a backend, AI Search, and Databricks jobs with Docker workloads |

The [services guide](docs/services/README.md) has the ports, backends and limits, also of the services not listed here. Selected Functions, web apps and Container Apps can [run local images](docs/services/README.md#app-workloads).

## Commands

| Command | Use |
|---|---|
| `globalstack doctor` | Check Node.js, ports, Docker and the settings of your Azure tools, and see what to fix. |
| `globalstack preflight` | [Check a compiled template](docs/iac/arm-templates.md#check-a-template-before-you-deploy-it) without deploying it. |
| `globalstack check` | [Find security misconfigurations](docs/ci/github-actions.md#fail-the-job-on-a-security-finding) in what you deployed, and fail a CI job on them. |
| `globalstack policy report` | [List the resources that break a policy](docs/services/README.md#policy-report), with the field that failed. |
| `globalstack explain` | [Look up an Azure error](docs/troubleshooting.md#look-up-an-error-code): its cause and its fix. |
| `globalstack snapshot` | [Save the state under a name](docs/state.md#named-snapshots) and return to it. |
| `globalstack mcp` | [Give a coding agent tools](docs/mcp.md) to deploy to the emulator and inspect it. |
| `globalstack state` | [Export, import or reset](docs/state.md#commands) the state of a running instance. |

`globalstack --help` lists all of them. Tests can also [assert which calls resources made](docs/services/README.md#assertions-in-tests) to each other.

## Evaluation and testing

[Application scenarios](experiments/production-scenarios/README.md) test deployments, requests, faults and recovery for document processing, financial research, support operations, an AI gateway and customer insights.

The read-only portal at `http://127.0.0.1:10010` shows resources, deployments, changes, security findings and observed calls between services. Evaluation settings can restrict inspection routes.

For agent tasks, a separate [grader](docs/evaluation/grader-interface.md) can inspect resources and request history, inject repeatable faults and reset the environment. It is disabled by default. Isolate it from the agent. See the [Inspect integration guide](docs/evaluation/inspect.md) for examples.

Tests of AI applications can use Azure OpenAI addresses with a local model, recorded answers or [scripted answers](docs/configuration.md#scripted-answers). The [inference evaluation guide](docs/evaluation/inference-evaluation.md) has ready suites for promptfoo and the Azure AI evaluation SDK.

Optional [role checks](docs/evaluation/role-checks.md) restrict management access. Blob Storage supports public reads and shared access signatures. An [activity log](docs/services/README.md#activity-log) records management changes.

## Quickstart

For release 0.2.0, install Node.js 22.23.0 or newer and npm 10.9.9 or newer.

```bash
npm install --global --ignore-scripts globalstack-azure@0.2.0
globalstack start
```

In another terminal, run `globalstack status` and check the management API.

```bash
curl --fail http://127.0.0.1:4770/_globalstack/health
```

Use `--port` or `GLOBALSTACK_ARM_PORT` to change the HTTP port. Pass the URL printed at startup to `globalstack status --endpoint <url>` and `globalstack env --endpoint <url>`.

`globalstack env` prints local endpoint and identity variables. Follow the [client guides](docs/iac/README.md) for authentication and trust. For direct ARM requests, you can use the public development header `Authorization: Bearer globalstack-local-token` or the local identity.

Press Ctrl+C to stop. Management state stays in memory unless you set `GLOBALSTACK_STATE_DIR` before startup.

For HTTPS, start with `globalstack start --tls` (port 4771, configurable with `GLOBALSTACK_TLS_PORT`). Use `--proxy` for clients that use Azure hostnames. It also enables HTTPS.

## Try the demo from source

```bash
git clone --branch v0.2.0 --depth 1 https://github.com/haawklabs/globalstack.git
cd globalstack
npm ci
npm run demo
```

The demo starts a temporary server by default. Set `GLOBALSTACK_ENDPOINT` to reuse a running loopback instance. It deploys a template, reads back the managed identity, checks that an unsupported request fails and deletes the resource group. The demo runs without Docker.

## Run the container

```bash
docker run --rm -p 127.0.0.1:4770:4770 ghcr.io/haawklabs/globalstack:0.2.0
```

Run the health check above in another terminal. Publish any additional [ports](docs/endpoints.md) your application needs. Some services require a configured backend or Docker workloads.

## Limits and security

Compatibility depends on the resource type, client, API version and operation. Check runtime support separately from deployment support. Scripted or replayed responses cannot establish model quality.

Keep the emulator off untrusted networks. HTTP listeners check the request host and browser origin. See the [security guide](SECURITY.md) before adding names or origins with `GLOBALSTACK_ALLOWED_HOSTS` or `GLOBALSTACK_ALLOWED_ORIGINS`.

Docker workloads are disabled by default. Set `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` only on a trusted, disposable host. Before upgrading from 0.1.7 or older, or enabling workloads, review the [Linux networking and upgrade instructions](docs/security/network-behaviour.md#linux-host-input-policy-for-docker-workloads). With Docker workloads enabled, GlobalStack attempts to reclaim labelled containers and networks from stopped processes on the same host. Verify cleanup after interruptions.

The scenario suite runs 7 profiles across 5 applications with a deterministic model stub. It checks previously passing behaviour, runner failures and cleanup. A full run requires a disposable Docker host, application dependencies, at least 41 GiB free and acceptance of applicable image licences. Read the [prerequisites](experiments/production-scenarios/README.md#running-locally) first.

The separate Google Cloud workspace is experimental and on hold. The Azure package and compatibility results exclude it.

## Documentation

[Getting started](docs/getting-started.md) · [Tools for a coding agent](docs/mcp.md) · [Service scope](docs/SERVICE-SCOPE.md) · [Documentation index](docs/README.md)

[Azure evidence](docs/coverage/azure-evidence.md) distinguishes recorded responses from local expectations and replay coverage.

## Licence and independence

GlobalStack uses the [Apache 2.0 licence](LICENSE). Dependencies and optional emulator images retain their own terms. The licence excludes GlobalStack names and logos. See the [trademark policy](TRADEMARKS.md).
GlobalStack is independent of Microsoft. Microsoft does not sponsor or endorse it. Azure and other Microsoft product names are trademarks of Microsoft.
