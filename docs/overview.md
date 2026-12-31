# What is GlobalStack

GlobalStack is an open source local cloud emulator, starting with Azure. It runs on your machine and is built for testing infrastructure code and evaluating AI agents, with role checks, fault injection and built-in grading.

ARM templates, Bicep, Terraform and the Azure CLI deploy against it on `http://127.0.0.1:4770`, and selected services also get a local data plane that applications can call.

GlobalStack is an independent open source project. It is not affiliated with, endorsed by or sponsored by Microsoft.

## What it is for

- **Fast feedback on infrastructure code.** Deploy a template in seconds, read the resources back, and delete them, without a subscription or a bill.
- **Tests in CI.** Start the emulator in a GitHub Actions job and run your deployment and application tests against it.
- **Agent evaluations.** An AI agent can use GlobalStack as its cloud. A grader reads what it built through a separate, token-protected listener that the deployment keeps away from the agent, and can inject faults from a seed.

## What it does not claim

GlobalStack accepts a resource type only when it has an implementation for it. Unknown types and incomplete requests fail instead of returning a made-up success.

Supporting a resource type does not mean full Azure compatibility. Each service covers a bounded set of operations, and no service is yet marked as validated against real Azure. Treat a passing local run as a fast first check, not as proof that the same deployment succeeds in Azure. The [conformance model](CONFORMANCE-MODEL.md) explains how support is verified, and [services](services/README.md) lists what each service covers.

## How it fits together

| Part | What it does |
|---|---|
| Management API | Port 4770. Create, read, update and delete resources with ARM requests, directly or from a template. |
| Local data planes | Ports for Blob, Queue and Table storage, Key Vault, Functions and more. See [endpoints](endpoints.md) and [services](services/README.md) for which services have one. |
| Portal | A read-only view of deployed resources and their change history at `http://127.0.0.1:10010`. |
| Container workloads | Off by default. With `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` on a trusted host, Function Apps, web apps and Container Apps that name a container image, and Linux VMs from Ubuntu images, run as containers. |
| State | In memory by default. Set `GLOBALSTACK_STATE_DIR` to keep it across restarts; see [state](state.md). |

## Security

GlobalStack is for local development and CI. It trusts anyone who can reach its ports, and its local token is a fixed public value, not a secret. Never expose it to a network you do not control. [Network behaviour](security/network-behaviour.md) lists every connection it can make.

## Next steps

- [Getting started](getting-started.md): install, start the emulator and deploy your first template.
- [Infrastructure as code](iac/README.md): guides for Terraform, Bicep, ARM templates, the Azure CLI and more.
- [Troubleshooting](troubleshooting.md): common errors and how to fix them.
