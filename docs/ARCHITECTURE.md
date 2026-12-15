# Architecture

GlobalStack Azure is organized around one rule: infrastructure testing and local emulation are useful only when their support boundaries are explicit.

## Main Components

| Component | Location | Role |
|---|---|---|
| Capability registry | `packages/core/src/azure-tier1-capabilities.mjs` | Defines Tier 1 and Tier 2 capabilities, AWS analogues, Azure resource types, backing engines, and known gaps. |
| Platform renderer | `scripts/render/render-platform-templates.mjs` | Renders Azure platform runner images, lifecycle stages, and sample tasks into `dist/platform-images/`. |
| Hybrid renderer | `scripts/render/render-hybrid-artifacts.mjs` | Renders support coverage docs and a Compose file that runs Microsoft's emulators beside GlobalStack for comparison. |
| ARM facade | `packages/azure-control-plane/src/server.mjs` | Provides a local Azure management-plane HTTP surface. |
| Provider validation | `packages/azure-control-plane/src/provider-validation.mjs` | Encodes Azure-captured validation responses. |
| Resource store | `packages/core/src/resource-store.mjs` | Stores resource groups, resources, and selected lifecycle state in memory. |
| Data-plane routers | `packages/azure-data-plane/src/` | GlobalStack's own data-plane listeners (storage, Functions, Event Grid, API Management, App Configuration and others) and the runtimes that start workload containers. |
| Capture classifier | `packages/conformance/src/azure-capture-classification.mjs` | Classifies live Azure captures by validation depth. |
| Conformance tests | `packages/conformance/src/` | Verifies registry, local expectations, lifecycle behavior, and emulator integration. |

## Runtime Flow

1. A generated platform template or smoke test sends Azure-shaped ARM calls.
2. The ARM facade parses resource-group or provider routes.
3. Unknown resource types or missing `api-version` fail closed.
4. Known resource types map to a capability from the registry.
5. Captured provider validation is applied before local state mutation.
6. Local resources are stored with capability metadata and explicit support state.
7. Data-plane requests are served by GlobalStack's own routers. Some tests also run a Microsoft emulator to compare answers.

## Capture-To-Test Flow

1. `npm run conformance:catalog` renders candidate Azure API calls.
2. `npm run conformance:azure` or a targeted capture script runs against real Azure only when explicitly enabled.
3. Capture fixtures are sanitized into `fixtures/azure-captures/` or `fixtures/azure-lifecycle-captures/`.
4. `npm run conformance:classify` labels capture evidence by validation depth.
5. `npm run conformance:expectations` and `npm run lifecycle:expectations` render local expectations.
6. Tests replay those expectations against the local ARM facade.

## Template Flow

1. The capability registry drives supported Azure platform surfaces.
2. `npm run render` writes platform runner templates under `dist/platform-images/`.
3. Task `metadata.json` selects `provider=GlobalStack` or `provider=Azure`; if metadata is absent, `PROVIDER` / `CLOUD_PROVIDER` can select the backend.
4. Platform runners share the `ghcr.io/haawklabs/globalstack/azure-emulator:local` sidecar in GlobalStack mode and use platform-specific runner images for CLI/toolchain behavior.
5. Each platform runner executes `build`, `lint`, `unit-tests`, `deploy`, `integration-tests`, and `destroy`.
6. Bicep compiles Bicep and deploys the compiled ARM template through the selected Azure-shaped REST path.
7. Terraform and OpenTofu run native AzAPI provider `apply` / `destroy`; in GlobalStack mode the runner supplies a local Azure CLI token shim and TLS proxy to the sidecar.
8. Pulumi TypeScript, Pulumi Python, and Pulumi YAML run native Azure Native `pulumi up` / `destroy`; in GlobalStack mode the runner keeps the Pulumi program Azure-native and transparently routes Azure identity and management hostnames to the sidecar.
9. Ansible runs native `azure.azcollection` modules through the same transparent GlobalStack routing.
10. ARM JSON validates and deploys the shared ARM contract through the same Azure-shaped path.
11. `npm run smoke:deploy` exercises generated use cases against the local hybrid backend by default.
12. `npm run validate` checks generated templates, coverage records and smoke results for consistency.

Run the Bicep lifecycle with:

```bash
npm run smoke:bicep-runner
```

Lifecycle reports are written to `dist/platform-images/azure-bicep/reports/`.

Run the full platform lifecycle matrix with:

```bash
npm run smoke:platform-runners
```

The matrix writes `dist/platform-lifecycle-smoke-results.json` plus per-platform reports under `dist/platform-images/<platform>/reports/`. See `docs/runbooks/PLATFORM-RUNNER-LIFECYCLE.md` for the platform checklist and current support boundary.

## Emulator Strategy

The default process serves every data plane it has from GlobalStack's own code. There are three kinds of backing:

- GlobalStack's own routers, for example Blob, Queue and Table storage, Functions HTTP routing, Event Grid delivery, API Management and App Configuration.
- Local engines that GlobalStack starts or connects to, such as PostgreSQL, MySQL, Redis, an OCI registry and workload containers.
- A management-plane record only, where no local runtime exists. Service Bus messaging and the Durable Task Scheduler get a listener only when the native Functions platform is wired, as the production scenarios do.

Microsoft's own emulators (Azurite, Cosmos DB, Service Bus, Event Hubs, App Configuration) are not part of the request path by default. The exception is opt-in: with Docker workloads enabled and Microsoft's license terms accepted, each deployed Service Bus or Event Hubs namespace is served by Microsoft's emulator for it (see [Service Bus and Event Hubs messaging](services/README.md#service-bus-and-event-hubs-messaging)). `npm run hybrid:render` writes a Compose file that runs them beside GlobalStack, and some tests use them to compare answers. The Durable Task Scheduler is the one capability backed by a Microsoft emulator image.

None of those modes automatically means full Azure parity. See `docs/CONFORMANCE-MODEL.md`.

## Generated Documentation

- `docs/SERVICE-SCOPE.md` is generated from the capability registry plus capture classifications.
- `docs/REPO-MAP.md` is generated from repo files, npm scripts, and registry counts.
- Rebuild them with:

```bash
npm run docs:nav
```
