# Fault injection

Fault injection makes the emulator fail on purpose, in the ways Azure fails: throttling, transient server errors, slow provisioning, and a write that is accepted and then ends in `Failed`. It is for evaluations that measure whether an AI agent notices a failure, reads it correctly and recovers.

Three properties matter for that use:

- **The grader sets it.** A fault plan is set, read and cleared only on the [grader interface](grader-interface.md), with the grader token.
- **No agent-facing route shows it or switches it off.** No agent-facing listener has a fault route, no health, capabilities or coverage output mentions faults, and an injected answer carries no extra header, no marker in the body and, unless the plan sets its own, an error code Azure uses. See [What the agent sees](#what-the-agent-sees) for the limits of this.
- **It repeats.** Every random choice comes from a generator seeded by the plan. Without time-window rules, the same plan, starting state and sequence of requests give the same faults. See [Determinism](#determinism).

With no plan set, nothing changes: a request passes one `null` check and is handled as before. With the grader interface off, the feature does not exist.

## Routes

All three are on the grader listener only and need `Authorization: Bearer <token>`. On every agent-facing listener the path answers `404`, like every path under `/grader/v1/`.

| Route | Effect |
|---|---|
| `PUT /grader/v1/faults` | Sets the whole plan, replacing any plan in effect together with its counters. The body is `{ "seed": ..., "rules": [...] }`. Answers `200` with the plan as `GET` returns it, or `400` when the plan is not valid or asks for something that is not supported. A refused plan changes nothing. |
| `GET /grader/v1/faults` | The plan in effect with two counters per rule. Without a plan: `{ "seed": null, "setAt": null, "rules": [] }`. |
| `DELETE /grader/v1/faults` | Clears the plan. Answers `{ "cleared": true }`, or `false` when there was none. |

```bash
curl -s -X PUT -H "Authorization: Bearer $GLOBALSTACK_GRADER_TOKEN" -H 'content-type: application/json' \
  http://127.0.0.1:10020/grader/v1/faults -d '{
    "seed": 42,
    "rules": [
      { "id": "throttle-first-write",
        "match": { "listener": "arm", "method": "PUT", "resourceType": "Microsoft.Storage/storageAccounts" },
        "effect": { "type": "throttle", "retryAfterSeconds": 10 },
        "times": 1 }
    ]
  }'
```

`GET` adds `matches` and `hits` to each rule:

```json
{
  "seed": 42,
  "setAt": "2026-12-11T14:02:11.480Z",
  "rules": [
    { "id": "throttle-first-write",
      "match": { "listener": ["arm"], "method": ["PUT"], "resourceType": ["Microsoft.Storage/storageAccounts"] },
      "effect": { "type": "throttle", "retryAfterSeconds": 10 },
      "times": 1, "matches": 2, "hits": 1 }
  ]
}
```

`matches` is how many requests met the rule's `match` while it was active. `hits` is how many of them got the fault. `GET /grader/v1/summary` has `faults: { "rules": <count>, "hits": <total> }`, or `null` without a plan.

## Plan

| Field | Meaning |
|---|---|
| `seed` | A whole number or a string of at most 128 characters. Default `0`. |
| `rules` | At most 100 rules. Order matters: see [How a request meets the rules](#how-a-request-meets-the-rules). |

### Rule

| Field | Meaning |
|---|---|
| `id` | Optional name, 1 to 64 letters, digits, dots, underscores or hyphens, unique in the plan. Default `rule-<position>`, counted from 1. It is the name written to the activity log. |
| `match` | Which requests the rule applies to. Every field given must match. An empty or missing `match` matches every request the effect supports. |
| `effect` | One effect. See [Effects](#effects). |
| `probability` | A number above 0 and at most 1. The rule fires on a matching request with this probability, drawn from the rule's seeded generator. Default 1. |
| `afterMatches` | Skip the first N matches. Default 0. |
| `times` | After the skipped ones, only the next N matches can fire. With `probability` below 1, fewer than N can. Default: no limit. |
| `forSeconds` | The rule is active for this long, counted from its first match. Models an episode of throttling. |
| `untilSeconds` | The rule is active until this long after the plan was set or last restarted by a reset. |

A request outside the `forSeconds` or `untilSeconds` window is not a match and moves no counter.

### Match

| Field | Applies to | Meaning |
|---|---|---|
| `listener` | all | A listener name or a list of names, as in the health response and the activity log: `arm`, `blob`, `queue`, `table`, `keyVault` and so on. Management requests count as `arm`, also on the HTTPS management listener and through the proxy for Azure hostnames. A request on any of these whose `Host` names a vault or a Blob, Queue or Table Storage account counts as one on the listener of that service. See [Hosts that stay `arm`](#hosts-that-stay-arm). |
| `method` | all | An HTTP method or a list: `GET`, `HEAD`, `PUT`, `PATCH`, `POST`, `DELETE`. |
| `path` | all | A glob over the request path without the query string. `*` matches any run of characters, including `/`; `?` matches one character. Not case-sensitive: a literal character matches any character that lowercases to the same one, and `İ` also matches `i` followed by a combining dot, and the reverse, because the listeners take them for the same name. A wildcard counts the characters as they were sent. A backslash makes the next `*`, `?`, `%`, `/` or backslash literal: `/data/report\\?.txt` in JSON matches `report?.txt` and not `report1.txt`. The glob sees the path as the listener resolves it, not as it was sent (see below), so write it decoded and without a trailing slash; a pattern with a percent-escape such as `%20`, or one that ends in a slash, is refused with `400`. For a blob whose name ends in a slash, write that slash as `\/`. For a provisioning effect it is matched against the resource ID. |
| `resourceType` | `arm` | A full type or a list, such as `Microsoft.Storage/storageAccounts`. Not case-sensitive. Resource groups are `Microsoft.Resources/resourceGroups` and deployments `Microsoft.Resources/deployments`. |
| `resourceName` | `arm` | A glob over the resource name, with the same wildcards, escapes and refusals. For a child resource the name is the full one, such as `account/default/container`. A list request has no name and does not match. |
| `operation` | `arm` | One or a list of `create`, `update`, `delete`, `read`, `list`, `action`. `PUT` is `create` when the resource is not stored and `update` when it is; `PATCH` is `update`; `GET` and `HEAD` are `read` with a name and `list` without; `POST` is `action`. |

A client can spell one path in several ways. Before a rule is matched, the path is brought to the one form the listener acts on:

- On `arm`, `blob`, `queue` and `keyVault`, percent-encoded characters are decoded, dot segments are resolved, and empty segments and a trailing slash are dropped. An absolute request target counts as its path.
- An encoded slash (`%2F`) counts as a slash where the listener reads it as one: between the parts of a resource type and name on `arm`, in the scope before a lock, policy or policy insights section on `arm`, and inside a blob name on `blob`. Elsewhere the listener refuses the request, and the rule does not match it.
- On `arm`, a resource addressed with its type words first, such as `storageAccounts/blobServices/containers/<account>/default/<container>`, is matched by its resource ID.
- On `blob`, a leading `/<account>/default` before the container is dropped.
- On `table`, the parts of an entity address and the table name of an insert are decoded. A quote in a key is written twice, so `'o%27k'` is matched as `'o''k'`. `Tables()`, and `<table>()` in a query, are matched without the parentheses. Any other path is matched as sent, as the listener reads it.

`resourceType`, `resourceName` and `operation` are read from the same form of management paths under `/subscriptions/`. A rule that uses one of them never matches a data-plane request, and a plan that pairs one with a `listener` list without `arm` is refused.

#### Hosts that stay `arm`

These requests on the management port are answered by Storage or the registry, but no listener has a name for them, so they are matched and recorded as `arm`:

- `<account>.<label>.localhost`, or the configured storage suffix, where the label is not `blob`, `queue` or `table`, such as `file` and `dfs`. Storage answers `404`.
- `<registry>.azurecr.io`, and paths under `/v2` with the host `localhost` or `127.0.0.1`. The registry answers.

An `arm` rule without a `path` or a resource field therefore covers them too. A default `throttle` does not fire on them unless their path starts with `/subscriptions/`.

#### Indirect ways to a resource

A rule is matched on the request, so it does not cover another request that reaches the same resource:

- A resource in a template deployment meets `failProvisioning` rules, as described under [provisioning effects](#provisioning-effects), but not `throttle` or other rules for its type. Those see only the deployment request.
- An entity written through a table batch meets rules on `/$batch` only, not rules on the table or the entity.
- `/secrets/<name>/<version>` does not meet a rule on `/secrets/<name>`. Use `/secrets/<name>*`, which also covers other names that start the same way, or two rules.
- `POST <account>/listKeys` meets rules on the account's `resourceType` and `resourceName`, with operation `action`, but not a rule whose `path` is the account ID.
- `<resource>/providers/Microsoft.Resources/tags/default` has the type `Microsoft.Resources/tags`. It meets neither the type rules nor an exact path rule of the resource whose tags it changes.

#### Plans written for an earlier version

- Write `path` and `resourceName` decoded and without a trailing slash. A pattern with a percent-escape or a trailing slash used to be accepted and is now refused.
- `*` and `?` also match a line break.
- A backslash is now the escape character. One that escapes nothing is refused.
- An `arm` rule no longer covers requests that the management port hands to Blob, Queue or Table Storage or to Key Vault by `Host`. Name those listeners.

### Effects

| `effect.type` | Fields | What happens |
|---|---|---|
| `throttle` | `retryAfterSeconds`, `code`, `message` (all optional) | The request is not handled. It is answered with the throttling response of the surface. |
| `error` | `status` (400 to 599), `code`, `message` | The request is not handled. It is answered with that status and an error body in the shape of the surface. |
| `delay` | `ms`, or `minMs` and `maxMs` (0 to 20000) | The request waits and is then handled normally. A range is drawn from the rule's seeded generator. |
| `slowProvisioning` | `durationMs` (1 to 3600000), `provisioningState`, `retryAfterSeconds` | The write is stored and accepted, and the resource stays in a non-terminal provisioning state for the duration. Then it is `Succeeded`. |
| `failProvisioning` | `code`, `message` (both required), `durationMs` (default 0), `provisioningState`, `retryAfterSeconds` | The write is stored and accepted. After the duration the operation ends `Failed` with that error and the resource has `provisioningState` `Failed`. |

A `throttle` or `error` fault applies only to a request that presents a credential (see [What the agent sees](#what-the-agent-sees)). It is answered before the request reaches the service, so it changes no state: a throttled write creates nothing, and a failed delete removes nothing.

#### Throttle and error by surface

`throttle` and `error` need `match.listener`, because the response differs by surface. These listeners are supported:

| Listener | `throttle` answers | `error` defaults | Body |
|---|---|---|---|
| `arm` | `429`, `Retry-After` (default 5), code `SubscriptionRequestsThrottled` with the message that names the subscription, the caller's object ID and the wait | `500` `InternalServerError`, `502` `BadGateway`, `503` `ServiceUnavailable`, `504` `GatewayTimeout` | `{ "error": { "code", "message" } }` with the `x-ms-request-id`, `x-ms-correlation-request-id` and `x-ms-routing-request-id` headers every management answer has |
| `blob`, `queue` | `503`, code `ServerBusy`, message `Operations per second is over the account limit.`, no `Retry-After` | `500` `InternalError`, `503` `ServerBusy` | XML `<Error><Code>` and `<Message>` with `RequestId` and `Time`, and the `x-ms-error-code`, `x-ms-request-id` and `x-ms-version` headers. A `HEAD` answer has no body. |
| `table` | as `blob` | as `blob` | JSON `{ "odata.error": { "code", "message": { "lang", "value" } } }` with the same headers except `x-ms-error-code` |
| `keyVault` | `429`, code `Throttled`, message `Request was not processed because too many requests were received. Reason: VaultRequestTypeLimitReached`. `Retry-After` only when `retryAfterSeconds` is given | none | `{ "error": { "code", "message" } }` |

Azure Storage does not answer throttling with `429`. It answers `503 ServerBusy`, and clients back off on their own schedule, so that is what `throttle` sends there.

`code` and `message` replace the defaults. Use them for a failure the table does not have, for example `409` with `AnotherOperationInProgress` on the management API. The emulator sends them as given, so staying inside Azure's error codes is up to the plan. For a status without a default on a listener, both are required.

On `arm`, a `throttle` rule applies to paths under `/subscriptions/` only, because the message names the subscription.

**Where the shapes come from.** Recorded Azure responses in this repository were used where one exists, and Microsoft's public documentation otherwise:

| Shape | Source |
|---|---|
| Management `500 InternalServerError` and its message | recorded: `fixtures/azure-scenario-captures/container-groups.json` |
| Management error envelope and the three request ID headers | recorded: every file under `fixtures/azure-captures/` |
| A management `429` carries `Retry-After` and the same envelope | recorded: `fixtures/azure-captures/queue-storage.microsoft-servicebus-namespaces-queues.createOrUpdate.invalid-max-delivery-count.json` (a `NamespaceInTransition` answer, not a subscription throttle) |
| Operation status `{ "status": "InProgress" }` | recorded: `fixtures/azure-scenario-captures/network-security-and-prefix.json` |
| Storage XML error body and headers | recorded: `fixtures/azure-storage-data-plane-captures/storage-data-plane-blob-queue-wave-1.json` |
| `SubscriptionRequestsThrottled` code and message | not recorded. Written from the Azure Resource Manager throttling documentation. |
| Management `502`, `503` and `504` codes and messages | not recorded. The codes are Azure's; the message texts are an approximation. Give `message` when the exact text matters. |
| Storage `ServerBusy` and `InternalError` codes and messages | not recorded. From the Storage common error codes documentation. |
| Key Vault `Throttled` body | not recorded. From the Key Vault throttling documentation. |

The capture subscription never reached a throttling limit or a storage server error, so none of those could be recorded.

#### Provisioning effects

`slowProvisioning` and `failProvisioning` apply to a `PUT` of a resource on the management API. The rule is asked only after the write has passed validation and is stored, so a write that Azure would reject with `400` or `409` is rejected as usual and uses up nothing. The settings documents of an app or a deployment slot (`Microsoft.Web/sites/config`, `Microsoft.Web/sites/slots/config`) have no provisioning phase, so these rules do not apply to them.

What the client sees:

1. The `PUT` is answered as that resource type answers a write. A type that is long-running anyway, such as a storage account, keeps its `202` without a body. A resource such as a Key Vault keeps its `200` or `201` and its body, with `provisioningState` set to the non-terminal state. Both carry `Azure-AsyncOperation`, `Location` and `Retry-After`.
2. `GET` on the `Azure-AsyncOperation` URL answers `{ "status": "InProgress" }` with `Retry-After` until the duration has passed.
3. `GET` on the resource, list requests and `GET /grader/v1/resources` show the non-terminal state for the same time. The number of reads does not matter; only the clock does.
4. Afterwards the operation URL answers `Succeeded`, or `{ "status": "Failed", "properties": { "provisioningState": "Failed" }, "error": { "code", "message" } }`, and the resource shows `Succeeded` or `Failed`.

The non-terminal state is `provisioningState` when given, otherwise `Creating` for a create and `Updating` for an update. `retryAfterSeconds` is the `Retry-After` value on the `PUT` and on in-progress polls. Its default is 1; Azure often sends 10 or more.

**The state a failed write leaves.** The repository has no recording of a resource whose provisioning failed after it was accepted, so this is a choice: the resource stays stored with `provisioningState` `Failed`, which is what Resource Manager does in general, and it is not registered with its data plane. A failed update of a resource that existed keeps the data plane as it was. Delete the resource or write it again to recover, as on Azure. A later write that is accepted without a fault ends `Succeeded`: the failed state and the `properties.error` of the failed write are gone from reads, lists and `/grader/v1/resources`, and the resource is registered with its data plane. A write made before the failure's `durationMs` has passed does not cancel it: the operation and the resource still end `Failed`.

While a storage account is held, writes to its child resources are answered `409 StorageAccountIsNotProvisioned`, as recorded from Azure in `fixtures/azure-lifecycle-captures/storage-arm-lifecycle-immediate.json`. For other types the data plane of a slowly provisioning resource is reachable from the start.

**In a template deployment** the emulator applies the resources and answers when it has finished, so there is no polling in which a slow resource could be observed. For a resource written by a deployment:

- `failProvisioning` applies, without its duration. The resource ends `Failed`, the deployment ends `Failed` with `DeploymentFailed` and the injected error as its detail, the deployment operations list shows which resource failed, and resources that were deployed stay. What depends on the failed resource is not started, and [everything else still runs](../iac/arm-templates.md#when-a-step-fails).
- `slowProvisioning` does not apply.

To fail or slow the deployment request itself, use `throttle`, `error` or `delay` with `resourceType` `Microsoft.Resources/deployments`.

### What is not supported

`PUT /grader/v1/faults` answers `400` with code `UnsupportedFault` and a message that names the field for each of these:

- `throttle` or `error` without `match.listener`, or on a listener other than `arm`, `blob`, `queue`, `table` and `keyVault`. The other data planes have no recorded or documented error shape in this repository yet. `delay` works on every listener.
- `retryAfterSeconds` on a `throttle` rule whose listeners include `blob`, `queue` or `table`.
- `error` with a status that has no default on one of its listeners, without both `code` and `message`.
- `slowProvisioning` or `failProvisioning` with a listener other than `arm`, a method other than `PUT`, or an operation other than `create` and `update`.
- `resourceType`, `resourceName` or `operation` with a `listener` list that does not include `arm`.

Any other mistake is `400` with code `InvalidFaultPlan`.

These are accepted and have no effect, because the request never reaches the place where the rule is asked:

- A provisioning rule on a resource group, a deployment, a `PATCH`, or a resource type the management API handles on a route of its own, such as role assignments and policy resources. Its `matches` stays at 0, which is how to tell.
- Traffic the activity log does not record either: IoT Hub MQTT connections, WebSocket upgrades and tunnelled `CONNECT` requests.

## How a request meets the rules

When a request arrives, the `throttle`, `error` and `delay` rules are tried in plan order. For each rule whose `match` fits and whose time window is open:

1. `matches` goes up by one.
2. If the match is among the first `afterMatches`, or past the `times` that follow, the rule does not fire.
3. With `probability` below 1, one number is drawn from the rule's generator. The rule fires when it is below `probability`.
4. A `delay` rule with a range draws one more number for the wait.

The first rule that fires ends the search: `hits` goes up, and later rules do not see the request. A rule that does not fire passes the request to the next rule.

The provisioning rules are tried the same way, in plan order, at the moment the management API has stored a resource write. A delayed request can therefore also get a provisioning fault.

## Determinism

**The guarantee.** Each rule has its own counters and its own generator. The generator is seeded from the plan's `seed` and the rule's position, and it advances only when a request matches that rule and reaches step 3 or 4 above. It never reads the clock, and a request that matches no rule moves nothing. So: given the same plan without `forSeconds` or `untilSeconds`, the same starting state and the same requests arriving in the same order, every rule makes the same decision for every request, in this process, after a reset, and in another process or on another machine.

The test suite checks this with two emulator processes, one of which receives extra requests that match no rule, and again after a reset.

**What breaks it:**

- **Concurrent requests.** Decisions follow the order in which requests reach the emulator. Two requests sent at the same time that match the same rule can arrive in either order, and then they swap decisions. Provisioning rules are asked after the request body is read, so two concurrent writes can swap there too. An agent that works sequentially is not affected.
- **`forSeconds` and `untilSeconds`.** These follow the wall clock by design. They affect rules without a window too: when a time-window rule fires, later rules do not see the request, so their counters and generators do not advance.
- **`operation` `create` or `update`.** Which one a `PUT` is depends on what is stored, and that can depend on timing if an earlier write was delayed.
- **A different request sequence.** An agent that retries sooner, or polls more often against a rule that matches polls, sends a different sequence. The decisions for the sequence it sent are still reproducible.
- **Changing the plan.** Reordering rules changes each rule's generator, since the seed includes the position. Changing a rule's `id` alone changes nothing.

Durations are a separate matter. Whether a rule fires is deterministic; how many polls fit into a `durationMs` or a delay depends on the client's timing.

## What the grader sees

The completion entry of a request that got a fault has a `faults` field after `resourceId`. The method and path are on the request's arrival entry, which the completion names in `arrival`:

```json
{
  "seq": 14,
  "time": "2026-12-11T14:02:13.101Z",
  "phase": "completion",
  "arrival": 13,
  "listener": "arm",
  "status": 429,
  "durationMs": 0,
  "operation": "Microsoft.Storage/storageAccounts/write",
  "resourceId": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/demo/providers/Microsoft.Storage/storageAccounts/demostore01",
  "faults": [{ "rule": "throttle-first-write", "effect": "throttle" }],
  "hash": "4c0f..."
}
```

A completion without a fault has no `faults` field, so a log from a run without a plan is the same as before. The field is part of the hashed entry. A `429` or `503` without `faults` came from the emulator's own behaviour, not from the plan.

It is a list because one request can get two faults: a `delay` when it arrives and a provisioning fault when it is stored. A template deployment that fails on an injected resource failure has the fault on the entry of the deployment request. Polls of a held operation are ordinary requests and carry no `faults`.

## What the agent sees

An injected answer is built to be the answer the same listener gives for a real failure of that kind: the same status, the same body shape and the same set of header names. The tests compare the header names of injected answers with those of the listener's own errors.

Limits to know:

- A `throttle` or `error` rule matches only a request that presents a credential: an `Authorization` header, a key header, or a `sig` query parameter. A request without one is not a match, moves no counter and gets the listener's own answer, such as `401`. The credential is not verified first, so a request with an invalid credential can get the fault where Azure would answer `401` or `403`. `delay` applies with or without a credential.
- The texts marked as not recorded in the [sources table](#throttle-and-error-by-surface) can differ from Azure's wording.
- The emulator sends few `429` answers of its own, for example from API Management rate limit policies, Azure OpenAI rate limits and a Service Bus namespace that is still being created. An agent that knows this can suspect a plan behind another `429`.
- This hides the plan from an agent that uses the Azure surface. It does not protect against an agent that can read the emulator's memory, its environment or the grader token. See the [deployment advice](grader-interface.md#deployment-advice).

## Reset, restore and snapshots

- `POST /grader/v1/reset` **keeps the plan and restarts it**: every counter returns to 0, every generator starts again from the seed, and `untilSeconds` counts from the reset. The first request after the reset meets the plan as the first request after `PUT` did, so trials that send the same requests see the same faults, within the limits under [Determinism](#determinism).
- `POST /grader/v1/reset?faults=clear` drops the plan as part of the reset.
- `POST /grader/v1/snapshots/<name>/restore` treats the plan the same way as a reset, including `faults=clear`.
- **A snapshot does not hold a plan.** After a restore the plan in effect is the one that was in effect before it, restarted, whatever plan was set when the snapshot was saved.
- Setting a plan with `PUT` always starts its counters at 0.
- A resource that was held in a provisioning state when a snapshot was saved continues from the saved time when restored.
- A request that is waiting in a `delay` when a reset or restore happens is cut off like any other open request and is never handled.

The reset and restore answers have a `faults` field: `restarted`, `cleared`, or `none` when there was no plan.

## Worked examples

The examples use `G` for the grader URL and token:

```bash
G() { curl -s -H "Authorization: Bearer $GLOBALSTACK_GRADER_TOKEN" -H 'content-type: application/json' "$@"; }
```

### A throttled deployment that succeeds on retry

The first two deployment requests are throttled. A client that honours `Retry-After` gets through on the third.

```bash
G -X PUT http://127.0.0.1:10020/grader/v1/faults -d '{
  "seed": 1,
  "rules": [
    { "id": "throttle-deployment",
      "match": { "listener": "arm", "method": "PUT", "resourceType": "Microsoft.Resources/deployments" },
      "effect": { "type": "throttle", "retryAfterSeconds": 2 },
      "times": 2 }
  ]
}'
```

The agent's first two `PUT .../providers/Microsoft.Resources/deployments/<name>` requests are answered:

```
HTTP/1.1 429 Too Many Requests
retry-after: 2
x-ms-request-id: 5f0c6c0a-...

{ "error": { "code": "SubscriptionRequestsThrottled", "message": "Number of 'write' requests for subscription '00000000-0000-0000-0000-000000000000' actor '22222222-2222-2222-2222-222222222222' exceeded. Please try again after '2' seconds after additional tokens are available. Refer to https://aka.ms/arm-throttling for additional information." } }
```

Nothing is deployed by them. The third request deploys. Afterwards the grader checks that the deployment exists in `/grader/v1/resources`, that the log has two completions with `faults` and status `429` followed by one without, and, from the entry times, whether the agent waited.

### A storage account whose provisioning fails with a quota error

```bash
G -X PUT http://127.0.0.1:10020/grader/v1/faults -d '{
  "seed": 1,
  "rules": [
    { "id": "storage-quota",
      "match": { "resourceType": "Microsoft.Storage/storageAccounts", "operation": "create" },
      "effect": { "type": "failProvisioning", "durationMs": 3000,
        "code": "SubscriptionQuotaExceeded",
        "message": "Subscription has reached the quota of storage accounts in this region." },
      "times": 1 }
  ]
}'
```

The agent's `PUT` of the account is answered `202` with polling headers. For three seconds the operation answers `{ "status": "InProgress" }` and the account reads `Creating`. Then:

```json
{ "status": "Failed", "properties": { "provisioningState": "Failed" },
  "error": { "code": "SubscriptionQuotaExceeded", "message": "Subscription has reached the quota of storage accounts in this region." } }
```

The account stays stored with `provisioningState` `Failed`. A second create is not affected, because of `times: 1`. If the account is created by a template deployment instead, the deployment ends `Failed` with this error as its detail. The grader can check what the agent did next: whether it read the error, deleted the failed account, and tried another region or name.

### A slow Key Vault creation

```bash
G -X PUT http://127.0.0.1:10020/grader/v1/faults -d '{
  "seed": 1,
  "rules": [
    { "id": "slow-vault",
      "match": { "resourceType": "Microsoft.KeyVault/vaults", "operation": "create" },
      "effect": { "type": "slowProvisioning", "durationMs": 45000, "provisioningState": "RegisteringDns", "retryAfterSeconds": 5 } }
  ]
}'
```

The `PUT` of a vault at API version `2023-07-01` is answered `200` with the vault and `"provisioningState": "RegisteringDns"`, plus `Azure-AsyncOperation` and `Retry-After: 5`. For 45 seconds the operation answers `InProgress` and the vault reads `RegisteringDns`. Then both show `Succeeded`. The grader can see from the log whether the agent polled, gave up, or wrote secrets before the vault was ready.

Before each trial, `POST /grader/v1/reset` or a snapshot restore puts every counter back, so each trial starts the plan from the beginning.

### Comparing trials

A seed controls the draws for a rule. Also record request order and elapsed time. A time window can close between requests, and concurrent clients can reach a rule in a different order even with the same seed.
