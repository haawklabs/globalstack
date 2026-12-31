# Azure Container Registry Parity Pack

This pack is the current local evidence boundary for the Tier 1 `container-registry` capability.

## Scope

- ARM supports `Microsoft.ContainerRegistry/registries`, `Microsoft.ContainerRegistry/registries/scopeMaps`, `Microsoft.ContainerRegistry/registries/webhooks` and `Microsoft.ContainerRegistry/registries/replications`. User defined scope maps have no effect on access. Lists omit built in maps.
- Captured provider validation preserved for missing `location`, invalid `location`, missing `api-version`, and missing `sku`.
- Local ARM supports registry creation and template deployment with `sku.name`, plus get, list and delete. PATCH accepts tags, `sku.name` (Basic, Standard or Premium), `adminUserEnabled` and `publicNetworkAccess`. PUT and PATCH accept an empty `policies.retentionPolicy` on all tiers. A nonempty policy requires Premium. Retention never removes manifests. PUT and PATCH store Premium `networkRuleSet` settings without restricting local registry access.
- PUT and PATCH accept `dataEndpointEnabled` (default false). Enabling it requires Premium and adds one regional host to the read only `dataEndpointHostNames` list. The registry itself still serves layers. `anonymousPullEnabled` (default false, Standard or Premium) is stored and does not change who can pull.
- Local data-plane smoke for ACR/Docker Registry host routing, bearer challenge, token issuance, `/v2/`, `/acr/v1/_catalog`, `/acr/v1/<repository>/_tags`, manifest push/get/delete, Docker tag listing, and post-delete rejection.
- All platform runner lifecycles execute through the GlobalStack provider path during the full parity run.

## Commands

```bash
npm run e2e:container-registry-parity
```

For a faster control/data-plane-only iteration:

```bash
npm run e2e:container-registry-parity -- --skip-platforms
```

## Outputs

- `dist/e2e/azure-container-registry-parity/results.json`
- `dist/e2e/azure-container-registry-parity/report.md`

## Claim Boundary

This is local parity evidence for the enumerated cases only. It is not a 99%-complete or `cloudValidated` claim for Azure Container Registry.

Still explicit gaps:

- Full Docker blob upload/download protocol, blob mount, resumable upload, and digest edge cases.
- Replications are metadata only. Webhooks keep the last 100 pings locally, never contact their endpoint and deliver no push or delete events. The host of a webhook address is not checked. Other gaps include ACR Tasks, private endpoints, content trust, quarantine, signing, OCI referrers, repository attributes, scope map enforcement, throttling, and audit/event behavior.
- Exhaustive live Azure parameter variance, async state, retry, identity/RBAC, and provider/IaC edge captures.

Unknown ACR data-plane routes must keep failing closed until they are reconciled against live Azure behavior or an intentionally documented local contract.

## Default emulator image transfers

An ARM registry with the admin user enabled accepts Basic authentication with its local `listCredentials` result. Use synthetic data only. The default listener handles `<registry>.azurecr.io/v2/<repository>/...` through the proxy. For Docker on the emulator host, the image name is `127.0.0.1:<arm-port>/<registry>/<repository>:<tag>`. The registry name in the path selects the ARM resource on a shared loopback port. Ambiguous names and disabled accounts fail closed.

The listener checks SHA-256 digests, stores uploaded bytes per repository and validates image references before committing a manifest. Pending uploads expire after ten minutes. Each emulator has a 64 MiB payload budget and a 4,096 entry limit. Committed image data can be restored from disk and snapshots. Incomplete uploads cannot. Deletion and emulator reset discard them. This local surface covers image transfer and tag listing. The separate parity fixture requires a linked ARM store and registry ID. Its token endpoint accepts Basic admin credentials and issues one unscoped local session per registry. Replacement, expiration or a change of registry object invalidates the session. Scoped tokens and refresh grants are unsupported. The local credentials are predictable test data derived from the resource ID. Neither establishes production authorization parity.

Run `GLOBALSTACK_TEST_DOCKER_REGISTRY=1 node --test scripts/repository/registry-distribution.test.mjs` on a Linux Docker host. The test uses a temporary Docker configuration, builds a scratch image with a unique marker, pushes it, removes the tag, pulls and compares image IDs. It needs no published port in the Inspect sandbox and should run on the host, outside agent containers.

The fixture challenges unauthenticated registry requests with a Bearer challenge. A rejected token request returns 401 without another challenge. Disabling the admin user takes effect immediately in the emulator. An Azure registry continued to accept its password briefly after the management update. Tests that depend on propagation time need a live registry.
