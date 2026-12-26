<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/svg/lockup-horizontal-for-dark-bg.svg">
    <img src="docs/brand/svg/lockup-horizontal-for-light-bg.svg" alt="GlobalStack" width="420">
  </picture>
</h1>

[![CI](https://github.com/haawklabs/globalstack/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/haawklabs/globalstack/actions/workflows/ci.yml)

GlobalStack runs a bounded Azure management API locally so you can develop and test infrastructure without creating Azure resources. It also provides adapters for selected local service runtimes.

We started with Azure because we found plenty of ways to test AWS applications locally and wanted the same freedom to test an Azure deployment together with the application that depends on it. A successful deployment can still leave an invoice unreadable or a repair missing from the saved template.

Our goal across clouds is to ask the same questions with each provider’s own tools. Can the intended reader retrieve the invoice? Is a second caller denied? Does the saved infrastructure recreate the service? Each provider needs its own evidence for those answers. The [Google Cloud workspace](gcp/README.md) is experimental. The Azure results apply only to the operations tested on Azure.

GlobalStack is an independent open source project. It is not affiliated with, endorsed by or sponsored by Microsoft. Azure and other Microsoft product names are trademarks of Microsoft, used here only to describe the APIs GlobalStack emulates. The management API listens on port 4770 by default; set `GLOBALSTACK_ARM_PORT` to change it.

Status: development. Supported operations vary by service; see [service scope](docs/SERVICE-SCOPE.md). Registration of a resource type does not mean complete Azure compatibility. The [conformance model](docs/CONFORMANCE-MODEL.md) and [security review](docs/product/SECURITY-REVIEW.md) describe how support is verified and the remaining gaps.

## Run your first example

Install Node.js 22.23 or newer and npm 10.9.9 or newer. Docker and an Azure account are not required for this example. CI runs the full suite on Linux and native smoke tests on macOS and Windows (see [requirements](docs/getting-started.md#requirements)).

```bash
git clone https://github.com/haawklabs/globalstack.git
cd globalstack
npm ci
npm run demo
```

The demo starts a temporary server on a loopback port, deploys [an ARM template](examples/managed-identity/main.json), checks its resource ID output and managed identity, rejects an unsupported resource, and deletes its resources. It exits with a nonzero status if a check fails.

To keep the emulator running, use the `globalstack` command from the checkout:

```bash
npx globalstack start
```

It starts the management API on `http://127.0.0.1:4770` with the local data planes and the portal, and prints every endpoint with the variable that changes its port. Pass `--port` to move the management API, or `--random-ports` to bind free ports when the defaults are taken. In another terminal:

```bash
npx globalstack status
eval "$(npx globalstack env)"
curl --fail "$GLOBALSTACK_ENDPOINT/_globalstack/health"
npm run demo
```

`globalstack env` prints the endpoint and local identity variables read by Azure SDKs, the Azure CLI, the Terraform AzAPI provider and Pulumi. The management API is plain HTTP; tools that insist on HTTPS management endpoints, such as AzAPI, also need a local TLS proxy, which the [platform runners](docs/runbooks/PLATFORM-RUNNER-LIFECYCLE.md) provide. Run `npx globalstack --help` for all commands. To start GlobalStack in a GitHub Actions job, see the [setup action](docs/ci/github-actions.md).

The commands above run from a checkout. GlobalStack is also on the npm registry as [`globalstack-azure`](https://www.npmjs.com/package/globalstack-azure); the command it installs is `globalstack`:

```bash
npm install --global globalstack-azure
globalstack start
```

It needs Node.js 22.23 or later. In a checkout, `npm start` still runs the management API alone.

Stop the server with Ctrl+C. Management state is in memory and is lost on restart unless you set [`GLOBALSTACK_STATE_DIR`](docs/state.md). Protected resource requests need the header `Authorization: Bearer globalstack-local-token`. The token is a fixed public value, not a secret, and the demo sends it automatically.

## Run the container

Run the published image, built for `linux/amd64` and `linux/arm64`:

```bash
docker run --rm -p 127.0.0.1:4770:4770 ghcr.io/haawklabs/globalstack:0.1.8
```

Or build the image from this checkout:

```bash
docker build -t ghcr.io/haawklabs/globalstack/azure-emulator:local -f templates/emulator/Dockerfile .
docker run --rm -p 127.0.0.1:4770:4770 ghcr.io/haawklabs/globalstack/azure-emulator:local
```

Run `GLOBALSTACK_ENDPOINT=http://127.0.0.1:4770 npm run demo` from another terminal. This publishes only the management API port. The container also serves the data-plane endpoints; publish their ports with more `-p` flags (see [endpoints](docs/endpoints.md) and the full [port reference](docs/PORTS.md)).

Requests must use a loopback name, an IP address or an Azure service hostname in the `Host` header. To reach GlobalStack under another name, such as a Compose service name, list it in `GLOBALSTACK_ALLOWED_HOSTS` (comma-separated). Browser pages outside `localhost` must also be listed in `GLOBALSTACK_ALLOWED_ORIGINS`.

## Security

GlobalStack is for local development and CI. It trusts anyone who can reach its ports, and its local token is not a secret. Features that start containers through the Docker socket, such as local AKS clusters, are off by default; set `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` only on a trusted, disposable host. Containers and networks it creates are labelled with the owning process, and a new GlobalStack process removes those left by one that stopped without cleaning up. Never expose GlobalStack to a network you do not control. See [SECURITY.md](SECURITY.md).

## What this verifies

The quickstart verifies local management API behavior. It does not start databases, brokers, storage engines or function workers. Those runtimes have separate dependencies and tests. An accepted management resource does not by itself prove that an application can use its data plane.

Each IaC tool has a guide under [docs/iac](docs/iac/README.md); maintainers can find runner internals in the [platform lifecycle runbook](docs/runbooks/PLATFORM-RUNNER-LIFECYCLE.md). Platform compatibility depends on provider version, resource type and operation. The Terraform runner uses AzAPI.

## Production scenarios

Five production-shaped applications deploy unchanged Bicep templates and application images through the management API and run against local data planes: document processing and search, financial research with retrieval, a support operations agent, an enterprise AI gateway, and customer insights. Each scenario injects faults (outages, revoked roles, bad deployments) and checks recovery. Scenarios 3 to 5 deploy with private endpoints, and the checks confirm that public access is refused.

`npm run e2e:scenarios` runs all five against a deterministic model stub and compares every check with the committed [baseline](experiments/production-scenarios/regression/baseline.json). It needs Docker, `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` on a disposable host, and at least 40 GiB of free disk. See [production scenarios](experiments/production-scenarios/README.md).

## Local portal

`npx globalstack start` (or `npm run hybrid:emulator`) starts the management API with the local data planes and a read-only portal at `http://127.0.0.1:10010`. The portal lists deployed resources, deployments and their change history, and draws calls between resources as they happen. Set `GLOBALSTACK_PORTAL_PORT` to change its port.

## Agent evaluations

When an AI agent uses GlobalStack as its cloud, a grader can read the stored resources and a hash-chained, in-memory log of the HTTP requests on a separate, token-protected listener. The deployment must keep the agent away from that listener and from the emulator process. It is off by default; see [the grader interface](docs/evaluation/grader-interface.md). [`integrations/inspect/`](docs/evaluation/inspect.md) has a sandbox, a scorer and example tasks for the Inspect evaluation framework.

## Static Web Apps

The same process serves `Microsoft.Web/staticSites` content at `http://127.0.0.1:10014` (`GLOBALSTACK_STATIC_WEB_APPS_PORT`). GlobalStack does not build the app: upload the built output as a zip with the deployment token from `listSecrets`.

```bash
curl -X POST "http://127.0.0.1:10014/_globalstack/staticsites/deploy?environment=production" \
  -H "authorization: $DEPLOYMENT_TOKEN" -H "content-type: application/zip" --data-binary @dist.zip
```

Requests are routed by the site's `defaultHostname`, preview environment hostname or custom domain; `<hostname>.localhost:10014` works in a browser without DNS changes. `staticwebapp.config.json` in the zip controls routing. `/.auth/login/{provider}` shows a local sign-in form, and roles come from `createUserInvitation`. `/api/*` goes to a linked Function App, or to `GLOBALSTACK_STATIC_WEB_APPS_API_ORIGIN` (for example a `func start` host).

## Running app code

Function Apps, Container Apps and web apps are records by default. With `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1`, `globalstack start` runs the ones that name a container image (`linuxFxVersion: DOCKER|<image>` or a Container App image) from images already in the local Docker image store; nothing is pulled. Function and web apps answer on port 7071 under `<app>.azurewebsites.net`, and Container Apps answer on port 10018 under their ingress FQDN. Function Apps and Container Apps get a managed identity endpoint and can read blobs they hold a role for. A Function App's timer, queue, blob and Event Grid triggers fire and its queue and blob output bindings write; Service Bus and Event Hubs triggers do not run in the default process. [App workloads](docs/services/README.md#app-workloads) lists the limits.

## Virtual machines and instance metadata

Virtual machines, scale sets, managed disks and network interfaces are always available as ARM resources. With `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1`, a Linux VM from a Canonical Ubuntu 22.04 or 24.04 image runs as an `ubuntu` container: `osProfile.customData` runs as a cloud-init subset at first boot, run command and the CustomScript extension execute inside it, data disks are Docker volumes at `/datadisks/lun<N>`, and the container stops and starts with the VM. Each scale set instance is one such container. Windows VMs and other images are records only.

The instance metadata service listens on `GLOBALSTACK_IMDS_PORT` (default 10016) and requires the `Metadata: true` header, as Azure does. A local process cannot bind 169.254.169.254, so each VM container gets a `host.docker.internal` host entry and two environment variables pointing at the service: `AZURE_POD_IDENTITY_AUTHORITY_HOST`, which the Azure Identity SDKs use in place of the IMDS address, and `GLOBALSTACK_IMDS_ENDPOINT` for scripts such as `curl -H Metadata:true "$GLOBALSTACK_IMDS_ENDPOINT/metadata/instance?api-version=2021-02-01"`. The service must listen where containers can reach it, so set `GLOBALSTACK_IMDS_HOST` to the Docker bridge address or `0.0.0.0` on a trusted host. It identifies the calling VM by the container's address. From the host, send `x-globalstack-imds-caller: <VM resource ID>` over loopback instead. Tokens from `/metadata/identity/oauth2/token` are signed by a local key whose trust document is at `/_globalstack/trust` on the same port, over loopback only.

## Development checks

```bash
npm run check:local
npm run demo
```

Local checks require no Azure credentials. Tests that start a Kubernetes container run only with `npm run test:docker`. Azure captures and complete platform matrices are separate from the local checks.

## Documentation

- [Getting started](docs/getting-started.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Documentation index](docs/README.md)
- [Workspace guide](docs/WORKSPACE-GUIDE.md)
- [Conformance model](docs/CONFORMANCE-MODEL.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Service scope](docs/SERVICE-SCOPE.md)
- [Azure evidence by capability](docs/coverage/azure-evidence.md)
- [Development guide](DEVELOPMENT.md)
- [Artifact registry](docs/ARTIFACT-REGISTRY.md)
- [Repository map](docs/REPO-MAP.md)
- [Contributing](CONTRIBUTING.md)
- [Security](SECURITY.md)
- [Trademarks](TRADEMARKS.md)
- [Changelog](CHANGELOG.md)

## License

GlobalStack is licensed under Apache 2.0. See LICENSE. Dependencies and optional Microsoft emulator images retain their own licenses and terms.

The GlobalStack names and logos are not covered by the license. See the [trademark policy](TRADEMARKS.md).

<p align="center">
  <a href="https://github.com/haawklabs">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/brand/haawklabs/haawklabs-logo-horizontal-reversed.svg">
      <img src="docs/brand/haawklabs/haawklabs-logo-horizontal-color.svg" alt="haawklabs" width="160">
    </picture>
  </a>
</p>
