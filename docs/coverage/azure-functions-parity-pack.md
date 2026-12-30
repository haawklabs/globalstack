# Azure Functions Parity Pack

This pack is the local acceptance suite for Azure Functions server farm and Function App behavior before the capability moves closer to Azure parity. It does not replace live Azure capture for full deployment-package fidelity, full trigger sync semantics, scale controller behavior, broader non-HTTP trigger fidelity beyond the bounded local subset, full Durable Functions orchestration semantics, deployment slots, runtime image builds, managed identity token behavior, binding retries, or every management-plane parameter.

## What It Tests

Run:

```bash
npm run e2e:azure-functions-parity
```

The command writes:

- `dist/e2e/azure-functions-parity/results.json`
- `dist/e2e/azure-functions-parity/report.md`

By default it runs two layers:

| Layer | Scope | Required Result |
|---|---|---|
| Azure Functions ARM, Durable, trigger, and host-runtime matrix | Auth rejection, malformed/wrong token rejection, subscription mismatch rejection, missing `api-version`, missing resource group, captured server farm validation, server farm and Function App collection/delete-not-found behavior, documented server farm and Function App success shapes, async provisioning, Function App create/update/list/delete/post-delete, Function child-resource create/listKeys/host-key behavior for bounded HTTP/orchestrator/activity/timer/queue/blob/Event Grid/Service Bus/Event Hub trigger declarations, bounded sync-trigger actions, host status and SCM zipdeploy surfaces including deployment-log inspection, Azure-shaped admin trigger invocation, Durable orchestration management endpoints plus bounded activity execution/history, staged replay markers, timer semantics, fan-out activity batches, sub-orchestration history, checkpoint snapshots, explicit unexpected-event rejection, unsupported function action fail-closed behavior, ARM-template deployment, and local HTTP-trigger rejection/routing. | Every enumerated positive and negative case passes with Azure-shaped status and error expectations. |
| Platform runner matrix | Terraform, OpenTofu, Pulumi TypeScript, Pulumi Python, Pulumi YAML, Ansible, Azure CLI REST, Bicep, and ARM JSON deploy through the GlobalStack provider path. | Every platform reaches `destroy` with `PASS` and a `Succeeded` ARM deployment response. |

Use `npm run e2e:azure-functions-parity -- --skip-platforms` only for tight local debugging. `npm run validate` requires the platform matrix.

## Current Local Coverage

The Azure Functions matrix covers these deployment states:

- A request without a bearer token fails with `401 InvalidAuthenticationToken`.
- Malformed and wrong bearer tokens fail with `401 InvalidAuthenticationToken`.
- Requests scoped to a different subscription fail with `403 AuthorizationFailed`.
- A provider request without `api-version` fails with `400 MissingApiVersionParameter`.
- Creating a server farm in a missing resource group fails with `404 ResourceGroupNotFound`.
- Empty server farm and Function App collection lists return `200` with an empty `value` array before create.
- Deleting missing server farms and Function Apps returns `204`, matching the local captured delete-not-found policy.
- Empty server farm and Function App bodies fail with captured `400 LocationRequired`.
- Invalid server farm and Function App locations fail with captured `400 InvalidResourceLocation`.
- Invalid server farm SKU preserves the captured `400 BadRequest` response.
- Local Function App plans include Windows and Linux Y1 with an optional Dynamic tier, Linux EP1 and Windows EP1 through EP3. Plans default to `reserved: false`. Y1 plans answer `kind: functionapp`, except that a kind naming Linux stays as sent without `reserved: true`.
- New server farms and Function Apps return async-operation headers, transitional provisioning states, and then `Succeeded`.
- Function Apps require `kind` to include `functionapp`. When a direct PUT or template deployment creates an app without `properties.serverFarmId`, it creates or reuses the regional Consumption plan for its operating system in the same resource group. An explicit plan must already exist when the app is written.
- Function App names and server farm names are rejected when they violate the local Azure-shaped naming rules.
- Function App updates preserve generated host metadata like `<app>.azurewebsites.net`.
- Function child resources can be declared through `Microsoft.Web/sites/functions` with a bounded `httpTrigger`, `orchestrationTrigger`, `activityTrigger`, `timerTrigger`, `queueTrigger`, `blobTrigger`, `eventGridTrigger`, `serviceBusTrigger`, or `eventHubTrigger` subset and are synced into the local Functions router.
- Function `listKeys`, function `listSecrets`, and host `listKeys` actions return deterministic Azure-shaped key and trigger URL payloads for declared local functions.
- `syncfunctiontriggers` and `listsyncfunctiontriggerstatus` actions return bounded Azure-shaped trigger-sync responses for declared local functions.
- Azure-shaped host status and SCM deployment routes expose bounded runtime metadata plus deterministic zip-deployment and deployment-log inspection.
- Azure-shaped admin invocation accepts bounded timer-trigger, queue-trigger, blob-trigger, Event Grid-trigger, Service Bus-trigger, and Event Hub-trigger function routes with key enforcement and deterministic accepted responses.
- Durable orchestration management endpoints cover local start, status query, suspend, resume, external event delivery with unexpected-event rejection, terminate, and purge behavior for declared orchestrator/activity functions.
- Bounded Durable execution covers declared activity scheduling/completion history, duplicate instance rejection, unknown-activity rejection, replay history markers, staged replay progression across external-event and timer waits, future timer waiting, elapsed timer completion, fan-out activity batches, sub-orchestration history, and checkpoint snapshots for the local orchestration surface.
- Unsupported Function App child actions still fail closed instead of returning invented success.
- The local Functions router rejects unknown apps, unknown routes, disallowed methods, missing function keys, and wrong function keys.
- Anonymous HTTP triggers and function-key protected HTTP triggers route to local inspection responses for integration-test smoke.
- HTTP trigger routing accepts the default `/api/<route>` prefix and direct `<route>` form used by the local Functions host.
- Function App routes are removed after app deletion, and inspection rejects unknown apps.
- Server farm get/delete-after-delete and Function App list-after-delete behavior are covered.
- An ARM-template deployment can create the server farm and Function App together through the GlobalStack ARM deployment endpoint.

## Claim Boundary

Passing this pack means GlobalStack handles the listed Azure Functions control-plane, local HTTP-trigger smoke, bounded timer/queue/blob/Event Grid/Service Bus/Event Hub admin trigger invocation, bounded function `listSecrets`, bounded sync-trigger actions, bounded host status plus SCM zipdeploy and deployment-log inspection, bounded Durable management plus activity-history, staged replay, timer, fan-out, sub-orchestration, checkpoint behavior, and unexpected-event rejection, captured validation, and representative platform deployment paths correctly in the local emulator. It does not mean Azure Functions is `cloudValidated` for full packaging fidelity, full trigger sync fidelity, host runtime worker behavior, scale controller decisions, full Service Bus/Event Grid/blob/timer/Event Hub trigger semantics, full Durable Functions deterministic replay/history/activity semantics, slots, managed identity tokens, app settings encryption, VNet integration, deployment failures, or every live Azure validation edge.

Promote behavior from this pack into a stronger claim only when there is cleanup-verified Azure evidence, official documentation-backed behavior with tests and a caveat, or an explicit out-of-scope declaration.
