# GlobalStack Docs Index

This index has two parts. **Using GlobalStack** is for people who run the emulator and deploy to it. **Maintaining GlobalStack** is for people who change the emulator itself.

## Using GlobalStack

These pages are also published at [docs.haawklabs.com/globalstack](https://docs.haawklabs.com/globalstack/overview/). New here? Read [What is GlobalStack](overview.md), then [Getting started](getting-started.md). It covers install, the local token and a complete deployment with `curl`.

| I want to | Read |
|---|---|
| Install, start and deploy my first template | [Getting started](getting-started.md) |
| Know which ports exist and how to call a data plane | [Endpoints](endpoints.md), [Port reference](PORTS.md) |
| Use Bicep, ARM templates, Azure CLI, Terraform, OpenTofu, Pulumi or Ansible | [IaC tools](iac/README.md) |
| Run a runner container with my own project | [IaC tools](iac/README.md#run-a-runner-with-your-own-project) |
| Start GlobalStack in a GitHub Actions job | [GitHub Actions](ci/github-actions.md) |
| Change ports, hosts, identity or backends | [Configuration](configuration.md) |
| Check which network connections GlobalStack can make | [Network behaviour](security/network-behaviour.md) |
| See which services are supported and how deeply | [Services](services/README.md) |
| Check a template before I deploy it | [ARM templates](iac/arm-templates.md#check-a-template-before-you-deploy-it) |
| Save, restore or export the state | [State](state.md) |
| Let a coding agent use the emulator through tools | [Tools for a coding agent](mcp.md) |
| Find security misconfigurations and fail a CI job on them | [GitHub Actions](ci/github-actions.md#fail-the-job-on-a-security-finding) |
| List the resources that break a policy | [Policy report](services/README.md#policy-report) |
| Fix an error, or look up its code | [Troubleshooting](troubleshooting.md) |
| Grade what an AI agent did against the emulator | [Grader interface](evaluation/grader-interface.md) |
| See who is trusted in an agent evaluation and what a result means | [Threat model for agent evaluation](evaluation/threat-model.md) |
| Serve only what one evaluation workload needs and refuse the rest | [Evaluation profiles](evaluation/evaluation-profiles.md) |
| Give an agent an identity with limited roles | [Role checks and limited identities](evaluation/role-checks.md) |
| Make the emulator throttle, fail or provision slowly, from a seed, without the agent seeing the switch | [Fault injection](evaluation/fault-injection.md) |
| Run the container without egress, as non-root and read-only, and see its measured startup time and memory | [Sandbox profile](evaluation/sandbox-profile.md) |
| Use unmodified Azure clients from another container on a network without egress | [Clients in another container](evaluation/container-networking.md) |
| See which real clients were run from a second container, with versions | [Verified clients in a second container](evaluation/second-container-clients.md) |
| Run Terraform azurerm without network access, from a provider mirror | [Terraform without network access](iac/terraform-offline.md) |
| Use the emulator as the cloud of an Inspect task, with a scorer that reads the grader | [Inspect](evaluation/inspect.md) |
| Evaluate patches to deployment repositories | [Repair repositories](evaluation/repair-repositories.md) |
| Run a promptfoo or Azure AI evaluation SDK suite in CI, with local or scripted answers | [Inference evaluation](evaluation/inference-evaluation.md) |
| See the recorded results of the private storage task, check the published evidence and read what they do not show | [Results](evaluation/private-storage-results.md) |
| Understand what "cloud validated" means | [Conformance model](CONFORMANCE-MODEL.md), [Service scope](SERVICE-SCOPE.md) |

Per-tool pages: [ARM templates](iac/arm-templates.md), [Bicep](iac/bicep.md), [Azure CLI](iac/azure-cli.md), [Azure PowerShell](iac/azure-powershell.md), [azd](iac/azd.md), [Terraform](iac/terraform.md), [OpenTofu](iac/opentofu.md), [Pulumi](iac/pulumi.md), [Ansible](iac/ansible.md).

## Maintaining GlobalStack

Use the rest of this file as the routing table for work on the repository. If you are not sure which document applies, follow the row that matches the task.

### Default Reading Order

1. `WORKSPACE-GUIDE.md`
2. `CONFORMANCE-MODEL.md`
3. `ARCHITECTURE.md`
4. `SERVICE-SCOPE.md`
5. `product/PRODUCT-REPO-BOUNDARIES.md`
6. `product/EXTENSIONS.md`

Contributor workflow and local checks are described in `CONTRIBUTING.md` and `DEVELOPMENT.md` at the repository root.

### Task Routing

| Task | Read First | Then Read | Source Of Truth |
|---|---|---|---|
| Understand the project and its commands | `WORKSPACE-GUIDE.md` | `ARCHITECTURE.md`, `CONFORMANCE-MODEL.md` | Capability registry and conformance tests |
| Understand what is safe to claim | `CONFORMANCE-MODEL.md` | `SERVICE-SCOPE.md`, `docs/coverage/azure-evidence.md` | Azure captures, lifecycle captures, and conformance tests |
| Check current Tier 1/Tier 2 service scope | `SERVICE-SCOPE.md` | `docs/hybrid/README.md` | `packages/core/src/azure-tier1-capabilities.mjs` |
| Harden Azure Storage coverage | `docs/coverage/storage-hardening.md` | `docs/coverage/storage-parity-pack.md`, `CONFORMANCE-MODEL.md` | Storage captures, parity pack, Azurite E2E, and real Azure capture backlog |
| Harden Azure Service Bus coverage | `docs/coverage/service-bus-parity-pack.md` | `docs/hybrid/README.md`, `CONFORMANCE-MODEL.md` | Service Bus captures, official emulator E2E, parity pack, and real Azure capture backlog |
| Harden Azure Event Grid coverage | `docs/coverage/event-grid-parity-pack.md` | `docs/hybrid/README.md`, `CONFORMANCE-MODEL.md` | Event Grid captures, parity pack, local event router, and real Azure capture backlog |
| Harden Azure API Management coverage | `docs/coverage/api-management-parity-pack.md` | `docs/hybrid/README.md`, `CONFORMANCE-MODEL.md` | API Management captures, parity pack, local gateway router, and real Azure capture backlog |
| Harden Azure Functions coverage | `docs/coverage/azure-functions-parity-pack.md` | `docs/hybrid/README.md`, `CONFORMANCE-MODEL.md` | Azure Functions captures, parity pack, local HTTP-trigger router, and real Azure capture backlog |
| Harden Azure Key Vault coverage | `docs/coverage/key-vault-parity-pack.md` | `docs/hybrid/README.md`, `CONFORMANCE-MODEL.md` | Key Vault captures, parity pack, local secret/key data-plane router, and real Azure capture backlog |
| Harden Azure Container Registry coverage | `docs/coverage/container-registry-parity-pack.md` | `docs/hybrid/README.md`, `CONFORMANCE-MODEL.md` | Container Registry captures, parity pack, local image transfers, and real Azure capture backlog |
| Harden Azure Kubernetes Service coverage | `docs/coverage/aks-metadata-parity-pack.md` | `docs/coverage/aks-real-azure-differential.md`, `docs/hybrid/README.md`, `CONFORMANCE-MODEL.md` | AKS captures, metadata parity pack, kubeconfig action metadata, and guarded real Azure differential backlog |
| Change emulator behavior | `CONFORMANCE-MODEL.md` | `ARCHITECTURE.md`, `../CONTRIBUTING.md` | Capture fixtures and replay tests |
| Add or update provider validation | `CONFORMANCE-MODEL.md` | `ARCHITECTURE.md` | `fixtures/azure-captures/` |
| Add a real Azure capture | `CONFORMANCE-MODEL.md` | `WORKSPACE-GUIDE.md` | `fixtures/azure-captures/` and cleanup proof |
| Add lifecycle behavior | `CONFORMANCE-MODEL.md` | `ARCHITECTURE.md` | `fixtures/azure-lifecycle-captures/` |
| Add a Tier 1 or Tier 2 capability | `SERVICE-SCOPE.md` | `ARCHITECTURE.md` | Capability registry |
| Publish a version | `RELEASING.md` | `../CHANGELOG.md`, `product/SECURITY-REVIEW.md` | `.github/workflows/release.yml` and `scripts/repository/release-notes.mjs` |
| Work on platform images | `runbooks/PLATFORM-RUNNER-LIFECYCLE.md` | `ARCHITECTURE.md` | `scripts/render/render-platform-templates.mjs`, `templates/runner/stages/`, and generated `dist/platform-images/` |
| Clean repo runtime noise or decide what belongs in git | `product/PRODUCT-REPO-BOUNDARIES.md` | `ARCHITECTURE.md` | Product source stays in git; runtime logs, reports, and workdirs do not |
| Decide whether something belongs in core product code or an add-on | `product/EXTENSIONS.md` | `ARCHITECTURE.md` | Core runtime stays in `apps/` and `packages/`; optional add-ons belong under `extensions/` |
| Understand repo layout or add new files | `ARCHITECTURE.md` | `CONFORMANCE-MODEL.md` | Workspace packages and source-of-truth order |
| Review design decisions | `docs/decisions/` | `CONFORMANCE-MODEL.md` | ADRs |
| Check official/local emulator options | `docs/hybrid/README.md` | `SERVICE-SCOPE.md` | Capability registry and generated hybrid coverage |
| Run smoke deploys | `WORKSPACE-GUIDE.md` | `ARCHITECTURE.md` | `scripts/runtime/smoke-deploy-azure-usecases.mjs` |

### Source Of Truth Order

When files disagree, use this order:

1. Real Azure captures and lifecycle fixtures.
2. Official emulator tests.
3. Conformance tests and generated local expectations.
4. Capability registry.
5. Generated docs.
6. Hand-written architecture and runbook docs.

If generated docs disagree with source files, regenerate docs.

If hand-written docs disagree with captures, tests, or the capability registry, update the hand-written docs.

### Regeneration Commands

```bash
npm run docs:nav
npm run repo:clean-runtime:dry-run
npm run conformance:classify
npm run conformance:expectations
npm run lifecycle:expectations
npm run smoke:platform-runners
```

### Validation Commands

```bash
npm run ci:local
npm run providers:gaps
```

After real Azure work, confirm cleanup. This command runs against your real Azure subscription, not the emulator:

```bash
az group list --query "[?starts_with(name, 'rg-gs-life-') || starts_with(name, 'rg-gs-conf-') || tags.purpose == 'globalstack-conformance' || tags.purpose == 'globalstack-lifecycle'].{name:name,provisioningState:properties.provisioningState,location:location,tags:tags}" --output json
```

Expected result after cleanup is `[]`.
