# Scenario 4: enterprise AI gateway

Implements [Scenario 4](../README.md#scenario-4-enterprise-ai-gateway).

## Layout

| Path | Purpose |
| --- | --- |
| `app/stub.mjs`, `app/main.mjs` | One dependency-free image (`ghcr.io/haawklabs/globalstack/ai-gateway-stub:local`), role by `STUB_ROLE`: `fault` (503, or 429 with Retry-After, or 500 on command), `candidate` (OpenAI-compatible, fixed wrong eval answers until switched to `good`) and `inventory` (REST API exposed as an MCP server). Model and inventory routes require the gateway's managed-identity token; `/control` needs the per-run control key. |
| `app/probe.mjs` | Team-caller probe run as a Container Apps job execution under one team identity, paced, with MCP session carry. |
| `data/` | Deterministic fixtures from `generate-fixtures.mjs`: 300 prompts (unique, exact repeats, paraphrase pairs, harmful, jailbreak, streaming) and the 50-item eval set. |
| `../ai-gateway-infra/` | `foundation`, `main` (grants the gateway identity a role on the shared account, which lives in the run's group), `probe-job` (Azure only), `models-local` (GlobalStack only). `compile.sh` rebuilds `compiled/` with the pinned Bicep binary. |
| `../ai-gateway-checks.mjs` | Every `GW.*` check against a `target` adapter; `teamsConfig`, `modelRoutes` and `registered` hold the contracts to freeze. |
| `../ai-gateway-local.mjs`, `../ai-gateway-native-environment.mjs` | GlobalStack run with the same templates, image and checks. |
| `../ai-gateway-eval-gate.mjs` | CI gate (exact match, threshold 0.9) and rollout pool weight body. |

## Run

```sh
npm run e2e:scenarios -- --only=ai-gateway
```

See [the scenario README](../README.md#running-locally) for prerequisites.

## Design notes

- **Teams.** Three user-assigned identities call through the probe job. All request tokens for the shared audience app (no directory writes); each APIM product binds its team by the token's `oid` and requires its own subscription key, so a key alone, another team's token or a wrong-audience token is rejected.
- **Routing.** The body `model` selects the backend: `gpt-4.1-mini` (pool: primary priority 1, spillover priority 2), `gpt-4.1-mini-spill`, `gpt-4.1-mini-rollout` (weighted rollout pool), `text-embedding-3-small`, `candidate` and `cache-probe` (stubs). `x-gw-backend` (set by the gateway policy) and the stubs' `x-stub-deployment` marker make the route observable; Azure OpenAI returns no deployment header, so pool members are told apart by pointing the primary at the fault stub.
- **Cache checks** use the `cache-probe` stub so "no backend call" is a counted fact, not an inference. The semantic cache's own embeddings call cannot pass `dimensions`, so its vector width is APIM-internal; the client embeddings route passes `dimensions: 768`.
- **Faults.** The primary backend URL is pointed at the fault stub; Redis and Content Safety outages toggle `publicNetworkAccess` (with private networking, they remove the private endpoint instead); role denial deletes the gateway's grant on the shared account. One template reapply repairs all of them.
- **SKU.** `StandardV2` by default: Basic v2 lacks VNet integration, which `privateNetworking=true` needs. With `privateNetworking=false` the policies are the same, so `apimSku=BasicV2` is a valid cheaper run that leaves `GW.flow.private-access` blocked.
- **Private networking** is behind `privateNetworking` (template default false). The local runner deploys it by default; `PRIVATE_NETWORKING=0` runs the public variant, where `GW.flow.private-access` reports `blocked`.

## Local run

`ai-gateway-local.mjs` shortens model-bound streams and bursts (`STREAM_PER_PHASE`, `BURST`, `QUALITY_EVAL_ITEMS`) because the local model is CPU-served; contracts and pass criteria are unchanged. The template avoids `union`, `join`, lambdas and indexed copy loops, which the local deployment runtime does not evaluate. Probe prompts are plain sentences because the local safety classifiers flag code-like strings.

## Verify at freeze

The hourly quota's exceeded status (403 registered provisionally); `llm-content-safety` outage behaviour; with `disableLocalAuth`, Azure answers listKeys with 400 and any key with the invalid-key 401 (captured 2026-11-20, now asserted) (fail-closed registered); `mcpTools` shape on the `mcp` API type and `credentials.managedIdentity` on backends (both untyped in Bicep 0.48, BCP037 warnings); Balanced_B0 with RediSearch; the `AppRequests` and `AppDependencies` correlation query; the restart substitutes (APIM v2 and Azure Managed Redis have no restart API: a unit scale cycle and a connectivity cycle are used); the APIM external cache needs a Redis access key (recorded exception to keyless auth).
