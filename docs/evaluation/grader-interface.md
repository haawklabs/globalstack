# Grader interface

The grader interface is a separate listener for evaluations in which an AI agent uses GlobalStack as its cloud. The agent works against the Azure surface: the management API and the data-plane ports. A grader then needs to know what really happened, from a source the agent cannot reach, read or change. Asking the agent, or reading output the agent produced, is not such a source. The grader interface is trustworthy only when the [deployment](#deployment-advice) keeps the agent away from the grader listener and the emulator process.

The interface gives a grader:

- the stored resources, read from the emulator's own store,
- an activity log of HTTP requests and protocol connections on the agent-facing listeners, kept in memory with a hash chain,
- the IDs [each request wrote and removed](#what-a-request-wrote), and the [resolved body of each deployment step](#deployment-step-bodies),
- a [seal](#sealing-a-run) that ends a run and keeps the resource list and the log as they were at that instant,
- a reset that rebuilds the instance as a start does between tasks,
- named snapshots, to save a prepared state once and return to it before each task,
- [fault injection](fault-injection.md): seeded throttling, errors, delays and slow or failed provisioning that the grader sets and that no agent-facing route shows or changes.

It is off by default. With it off, no listener, route or response changes.

## Enable it

```bash
export GLOBALSTACK_GRADER_TOKEN="$(openssl rand -hex 32)"
GLOBALSTACK_GRADER_PORT=10020 npx globalstack start
```

| Variable | Default | Effect |
|---|---|---|
| `GLOBALSTACK_GRADER_PORT` | unset | Port of the grader listener. Unset, empty or `off` leaves the interface off. `0` binds a free port. |
| `GLOBALSTACK_GRADER_TOKEN` | unset | Bearer token every grader request must carry. At least 32 printable characters without spaces. The emulator does not start when the port is set and the token is missing or shorter. |
| `GLOBALSTACK_GRADER_HOST` | `127.0.0.1` | Address the grader listener binds. `GLOBALSTACK_HOST` and `--host` do not change it. |
| `GLOBALSTACK_GRADER_ACTIVITY_LIMIT` | `200000` | Most activity entries kept in memory. An HTTP request takes two or three entries. A protocol connection takes one. At least 5 with `refuse`. See [When the log is full](#when-the-log-is-full). |
| `GLOBALSTACK_GRADER_ACTIVITY_BYTES` | `33554432` | Most bytes of activity entries, each counted as its JSON with the hash. |
| `GLOBALSTACK_MAX_INFLIGHT_BYTES` | `16777216` | Most bytes of request bodies the agent-facing listeners hold at once, and so the largest body they accept. Applies only with the grader interface on. See [Limits on bodies and connections](threat-model.md#limits-on-bodies-and-connections). |
| `GLOBALSTACK_STORED_RECORD_BYTES` | `33554432` | Most bytes that stored resource groups, resources and deployment records take, by an estimate of their memory. Applies only with the grader interface on. See [Limits on stored records](threat-model.md#limits-on-stored-records). |
| `GLOBALSTACK_GRADER_ACTIVITY_FULL` | `refuse` | `refuse` turns requests and connections away from a full log. `drop` removes the oldest entries. |
| `GLOBALSTACK_GRADER_SNAPSHOT_LIMIT` | `16` | Most snapshots kept in memory. `0` turns snapshots off. See [Snapshots](#snapshots). |
| `GLOBALSTACK_GRADER_DEFER_IDENTITY` | `1` | By default, after reset or restore, the first Entra or Graph request starts a fresh directory and the first IMDS request starts its own identity service. Set to `0` to prepare both authorities during reset and avoid this first-request latency. Initial startup, Docker workloads and Entra data-plane trust keep eager initialization. |
| `GLOBALSTACK_ALLOW_AGENT_ADMIN` | unset | `1` keeps the state, check, calls, portal and [inspection](../endpoints.md#inspection-routes) routes open on the agent-facing listeners. See [What changes on the agent-facing listeners](#what-changes-on-the-agent-facing-listeners). |

`globalstack start` prints the grader URL with the other endpoints. The health response at `/_globalstack/health`, which the agent can read, does not list it. `--random-ports` does not turn the interface on and does not move a port you set; use `GLOBALSTACK_GRADER_PORT=0` for a free port. `globalstack doctor` checks the grader port when the variable is set.

Every request needs `Authorization: Bearer <token>`. Without it, or with another value, the answer is `401` for any path. The token is compared in constant time.

```bash
curl -s -H "Authorization: Bearer $GLOBALSTACK_GRADER_TOKEN" http://127.0.0.1:10020/grader/v1/summary
```

## Routes

All routes answer JSON. An unknown path is `404` and a wrong method is `405`.

| Route | Use |
|---|---|
| `GET /grader/v1/resources` | [The stored resources](#get-graderv1resources) |
| `GET /grader/v1/activity` | [The activity log](#get-graderv1activity) |
| `GET /grader/v1/summary` | [Counts, settings and lifecycle](#get-graderv1summary) |
| `POST /grader/v1/seal`, `GET /grader/v1/seal` | [End the run](#sealing-a-run), and read the receipt again |
| `POST /grader/v1/private-storage/prepare` | [Prepare the storage reads of a run](#storage-reads-of-a-prepared-run) |
| `GET /grader/v1/seal/resources`, `GET /grader/v1/seal/activity` | [The state and the log as sealed](#read-the-frozen-copies) |
| `POST /grader/v1/reset` | [Return to the just-started state](#post-graderv1reset) |
| `/grader/v1/snapshots` | [Save and restore named states](#snapshots) |
| `/grader/v1/faults` | [Fault injection](fault-injection.md) |

### `GET /grader/v1/resources`

Every stored resource group, resource and deployment, sorted by ID. Optional filters, all case-insensitive: `subscription`, `resourceGroup`, and `type` (the full type, such as `Microsoft.Storage/storageAccounts`).

```json
{
  "count": 1,
  "value": [
    {
      "id": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/demo/providers/Microsoft.Storage/storageAccounts/demostore01",
      "type": "Microsoft.Storage/storageAccounts",
      "name": "demostore01",
      "location": "eastus",
      "kind": "StorageV2",
      "sku": { "name": "Standard_LRS" },
      "tags": { "purpose": "demo" },
      "provisioningState": "Succeeded",
      "properties": { "provisioningState": "Succeeded", "supportsHttpsTrafficOnly": true }
    }
  ],
  "nextAfter": null
}
```

A resource that was stored with an `identity`, a `plan` or `zones` also has those fields, after `properties`. Other resources do not have the key.

To read the list in pieces, send `limit` (a number of resources), `maxBytes` (a size of JSON), or both. A page always holds at least one resource, so one resource larger than `maxBytes` still arrives, alone. `count` is the size of the whole filtered list. When `nextAfter` is not `null`, send it as `after` for the next page. It names the last resource of the page; when that resource is no longer in the list the answer is `409 ListChanged`, and the list is read again from the start.

Each page is read from live state at the time it is asked for. Only a stopped agent with no provisioning still pending gives pages that are one list. Otherwise a resource created, deleted, renamed or changed between two reads can be missed, returned although it is gone, or seen in a state it never had together with the others, and two resources that finish provisioning at the same moment can be reported in different states on different pages. An equal `count` on every page does not rule this out.

To avoid reading a state that is too large for you, send `refuseAbove`. When the stored resources hold more values and characters than that number, whatever the filters, the answer is `413 StateTooLarge` with the `chainId` and no resources. Counted are `id`, `type`, `name`, `location`, `kind`, `sku`, `tags` and `properties` of each resource, and `identity`, `plan` and `zones` where it has them: one for each value, which is each object, array, string, number, boolean and null at any depth and each of the eight fields that a resource lacks, and one more for each UTF-16 code unit of each string and each property name inside them. The subnets a virtual network lists and the private endpoint connections a resource lists are counted there too. The [bodies of deployment steps](#deployment-step-bodies) are not counted; they add at most 32 MiB. The emulator stops counting at the number and does not write the state out: with 205 MB and 512 MB stored, the answer came within 0.03 seconds.

A resource is never split across pages. A reader with a size limit of its own can send the same request again for each piece of the answer. A page of the [frozen list](#read-the-frozen-copies) can also be read with a `Range` header. The live list can change between two requests, so join pieces only when each was cut from an answer with the same hash. The [Inspect](inspect.md) client reads through the emulator container this way.

`properties` holds the stored values, so it can hold secrets such as app settings. This is one reason to keep the token away from the agent.

Some resource types answer an agent's first reads with intermediate states such as `Creating`, one step per read. The list reports such a resource with the values its provisioning ends with, including a failure that the operation would report, so the result does not depend on how often the agent polled. It does not wait for anything: the emulator has no provisioning work in progress behind those states. A resource held by a [fault plan](fault-injection.md) is reported in its held state until the hold ends.

#### Deployment step bodies

A stored deployment lists its steps in `properties.globalstackDeploymentSteps`. In this list, and in the frozen one, a step also has `body`: the resource body the template resolved to at that step, before the emulator applied it. It stays when a later write changes the resource, so it shows what a template deployed also after a repair by hand. A failed deployment has the bodies of the steps that ran, the failing one included.

```json
{ "operation": "PUT", "id": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/demo/providers/Microsoft.Storage/storageAccounts/demostore01", "status": 201,
  "body": { "location": "eastus", "kind": "StorageV2", "sku": { "name": "Standard_LRS" }, "tags": { "stage": "prod" } } }
```

- **Only the grader sees them.** No answer or header on an agent-facing listener, portal page, state file or snapshot holds a body.
- **Secrets.** A deployment whose template may handle a secret has no bodies: each of its steps has `"bodyAbsent": "secure"`. That is any template, nested ones included, that declares a `secureString` or `secureObject` anywhere (also in `properties`, `items` or `definitions`), takes a parameter from Key Vault or calls a `list*()` function. Nothing is evaluated for it: the text decides, and whether a value was read from a vault. A resource name built from a secure parameter still shows in IDs. A check that needs a body should not depend on such a template.
- **What is not found.** A secret written in the template, held by a plain parameter, or read with `reference()`. Treat the list as [secret](#get-graderv1resources) in any case.
- **Size.** The bodies of one deployment take at most 2 MiB of JSON, those of all stored deployments 32 MiB. A deployment that fits is not cut later, and deleting or replacing a deployment frees its room. With the process held to 512 MiB, 40 deployments of 400 resources and about 1.7 MB of bodies each took it to 229 MiB at most (187 MiB without the grader interface), a seal and reading the list in pages of 1 MiB to 293 MiB, and reading the whole list of 40 MB in one answer to 400 MiB.
- **No body.** Every step has either `body` or `bodyAbsent`, which says why there is none: `secure` when the deployment may handle a secret, `tooLarge` when it did not fit, `notKept` when the deployment came from a snapshot or a state file, `notEvaluated` when the step had no body to resolve. Only stored deployments have either field: a property of the same name on another resource is shown as it was sent.

### `GET /grader/v1/activity`

Entries from the agent-facing listeners since the start or the last reset, in chain order. Requests turned away by a [seal](#sealing-a-run) or a [full log](#when-the-log-is-full) are counted in the summary and have no entry. Each request is two entries: an `arrival`, written when the request line and headers are in and before anything acts on the request, and a `completion`, written when the handler finishes its answer. A request that is never answered leaves its arrival. `after=<seq>` returns entries with a higher sequence number. `limit=<n>` returns at most `n` entries (default 1000, at most 10000). `maxBytes=<n>` returns at most `n` bytes of entries as JSON, but always one entry (default and at most 4194304, which is 4 MiB). The byte limit holds on every page, so a page can have fewer entries than `limit`: read on until `nextAfter` is `null`. The fields around the entries add less than 1 KiB.

```json
{
  "chainId": "0b3c8f0e-5a51-4d0c-9a39-0c1f1f6f2f10",
  "genesis": "4c68eea8c815b8d80ba558483d1f2edee53ef9d73692b8c19b919e0e653622a7",
  "head": "e69fa7f32782c4777ba851766d3e79ecd36e6269785a8c1da2cfc3a181f89557",
  "count": 2,
  "dropped": 0,
  "lastDroppedHash": null,
  "previousHash": "4c68eea8c815b8d80ba558483d1f2edee53ef9d73692b8c19b919e0e653622a7",
  "entries": [
    {
      "seq": 1,
      "time": "2026-12-11T11:56:21.788Z",
      "phase": "arrival",
      "listener": "arm",
      "method": "PUT",
      "path": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/demo?api-version=2022-09-01",
      "principal": { "kind": "bearer" },
      "hash": "6b6735a925b681ef4ef52a628206269a0449ab84ba9b81e5317de59424b38ef9"
    },
    {
      "seq": 2,
      "time": "2026-12-11T11:56:21.790Z",
      "phase": "completion",
      "arrival": 1,
      "listener": "arm",
      "status": 201,
      "durationMs": 2,
      "operation": "Microsoft.Resources/subscriptions/resourceGroups/write",
      "resourceId": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/demo",
      "written": ["/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/demo"],
      "removed": [],
      "hash": "e69fa7f32782c4777ba851766d3e79ecd36e6269785a8c1da2cfc3a181f89557"
    }
  ],
  "nextAfter": null,
  "resetFrom": null
}
```

Fields of every entry:

| Field | Meaning |
|---|---|
| `seq` | Sequence number, from 1, without gaps. |
| `time` | When the entry was numbered. |
| `phase` | `arrival`, `completion`, `marker` for a reset, restore, late handler failure, late write or [protocol connection](#protocol-connections), or `seal` for the final entry. |
| `listener` | Name of the listener, as in the health response: `arm`, `blob`, `keyVault` and so on. Management requests are recorded as `arm`, also on the HTTPS management listener and through the proxy for Azure hostnames. A request on any of these whose `Host` names a vault or a Blob, Queue or Table Storage account is recorded under the listener of that service, which answers it, and so are other data-plane hostnames the proxy hands to a listener of their own. Requests answered by the registry, and storage hosts of other services such as `file` and `dfs`, are [recorded as `arm`](fault-injection.md#hosts-that-stay-arm). Protocol markers name their listener. Other markers and the seal entry have `grader`. |
| `hash` | See [Verify the chain](#verify-the-chain). |

Fields of an arrival:

| Field | Meaning |
|---|---|
| `method`, `path` | The request line. The query string is kept. A value is replaced with `REDACTED` when, ignoring case and separators, the parameter name ends in a credential word (`sig`, `signature`, `sas`, `key`, `token`, `jwt`, `secret`, `password`, `passwd`, `passphrase`, `passcode`, `pass`, `pwd`, `auth`, `authorization`, `bearer`, `assertion`, `credential`, `connectionString`, `connStr`, `authCode`, `authorizationCode`, `accessCode` or `codeVerifier`, also in the plural, with an index such as `[0]`, or followed by `value` or digits), when the name is `code` or ends in `code` after a separator, or when the value holds a JSON Web Token, or a `name=value` pair or JSON property with such a name, also when URL-encoded up to twice. There a bare `key`, `PartitionKey`, `RowKey` and `SortKey` are data. A value that is only `true` or `false` is kept, and so is a plain number under a name ending in `keys` or `tokens`, such as `max-keys=100`. A path segment that holds `sig=` or a JSON Web Token is replaced too. The path is recorded as the listener resolved it, so without dot segments; the query string is recorded as sent. `path` is cut at 2048 characters. |
| `principal` | The kind of credential presented: `bearer`, `sharedKey`, `sas`, `hmac`, `basic` or `apiKey`, or `null` when none was found. For a JSON Web Token, `objectId` holds its `oid` claim (or `sub`, or `appid`). The claim is recorded as sent, cut at 128 characters, and is not verified by the log. When it was cut, `principal` also has `truncated: true`. The `status` of the completion says whether the listener accepted the request. |
| `truncated` | Present and `true` only when `path` was cut. |

Fields of a completion:

| Field | Meaning |
|---|---|
| `arrival` | The `seq` of the arrival this answers. An arrival has at most one completion, of the same listener, later in the chain. |
| `status` | Response status. `0` when the connection closed before a response started; the request may still have changed state, so read the resources to know. |
| `durationMs` | Whole milliseconds from the arrival to the completion. |
| `operation`, `resourceId` | On the management API, the Azure operation name and the resource or scope it addresses, when the path is a subscription path. Otherwise `null`. Both come from the whole resolved path, also when `path` is cut, and each is cut at 2048 characters of its own. A request on the management port whose `Host` names the registry is recorded as `arm` but answered by the registry, so it has `null` whatever its path looks like, unless an injected fault answered it or it was cut off during an injected delay; such an entry has a failing status or `0`. They say what was asked, not that it succeeded: read `status` with them. |
| `faults` | Present only when a [fault plan](fault-injection.md) acted on the request: a list of `{ "rule", "effect" }`. A completion without an injected fault has no such field. A list of more than 100 is cut to one item for each rule. |
| `handlerFailed` | Present and `true` only when the emulator's own handler failed on the request. See [When a request handler fails](#when-a-request-handler-fails). |
| `written`, `removed` | The IDs of what the request stored and deleted. A completion of `arm` always has both lists, empty when it did neither. One of another listener has them only when one holds an ID. See [What a request wrote](#what-a-request-wrote). |
| `unfinished` | Present and `true` only when the connection went away while the handler was running. One [late write](#what-a-request-wrote) marker for this arrival follows. |
| `truncatedFields` | Present only when one of `operation`, `resourceId`, `faults`, `written` and `removed` was cut: a list of their names. |
| `limit` | Present only when the request was refused by a [limit on bodies and connections](threat-model.md#limits-on-bodies-and-connections): `bodyBytes`, `bodyTime`, `bytesInFlight`, `answersInFlight` or `requestsInFlight`, or by the [limit on stored records](threat-model.md#limits-on-stored-records): `storedRecords`. |

With these limits one entry is less than 40 KiB of JSON, plus at most 256 KiB of IDs, whatever a request holds.

A completion is written when the handler finishes its answer, whether or not the client has read it, or when the connection goes away first. An arrival without a completion is a request that was still open when the log was read: the handler had not answered and the connection was still up. Judge a task by completions, and read an open arrival as a request whose effect is not known yet. A completion with status `0` is a request that ended without an answer, not an answered one. A request that was open when a reset or a restore replaced the chain has its arrival in the old chain and no completion anywhere.

A marker holds `method`, `path`, `status` and `operation` in place of the fields above. A marker of a [late handler failure](#when-a-request-handler-fails) has only `operation` set, and `arrival`. The marker of a [late write](#what-a-request-wrote) also has `written` and `removed`, and `truncatedFields` or `unfinished` when they apply.

Fields of a seal entry, which is the last of its chain:

| Field | Meaning |
|---|---|
| `stateHash` | SHA-256 of the frozen resource list. See [Read the frozen copies](#read-the-frozen-copies). |
| `resources` | How many resources that list holds. |
| `drained`, `cut`, `refused` | As in the [receipt](#sealing-a-run). |
| `profile` | Present when an evaluation profile is active. |
| `unfinished` | Present only when it is above `0`: how many handlers were still running when `drainMs` had passed. Each has a [late write](#what-a-request-wrote) marker with `unfinished: true`, which holds what it wrote until the seal, also when it ended while the seal closed the connections. |
| `privateStorageAccess` | Present for a prepared seal and carries the storage observation. |
| `unrecordedWrites` | Present only when it is above `0`: what the log had no room for, counted as the IDs of each missing [late write](#what-a-request-wrote) marker, or as one for a marker without IDs. |
| `cutConnections`, `unrecordedConnections` | Present only when above `0`. These count protocol connections closed by the seal deadline and connections that could not be logged for lack of room. |

#### Protocol connections

AMQP, Kafka, MQTT, TDS and Redis connections handled by the emulator use one marker with operation `GlobalStack/grader/connection`. It enters the same chain as HTTP at close. TLS listeners begin recording after the handshake. The TDS gateway begins at TCP accept. MQTT over WebSocket uses the same MQTT marker.

| Field | Meaning |
|---|---|
| `protocol`, `listener` | The protocol and listener name. Listener names are `amqp`, `amqps`, `kafka`, `serviceBus`, `iotHubMqtt`, `sql` and `redis`. |
| `resourceId`, `principal` | The resolved target and the device ID, verified object ID or SQL login if available. The SQL identity is recorded after the engine accepts the login. Unavailable values are `null`, including targets over 512 characters and identities over 128. For a native Service Bus connection, the first queue admitted by authentication identifies the target. |
| `accepted` | Whether the emulator admitted the connection. For AMQP and Kafka forwarding and Redis, this means the connection reached the backend. The backend handles authentication and individual operations on those forwarded connections. |
| `startedAt`, `endedAt` | When the listener began recording and when the connection ended. |
| `bytesIn`, `bytesOut` | Bytes read from and written to the client, as counted by the listener socket. |

The log contains connection metadata only. Payloads, SQL text and credential fields stay out of the marker. Its `method`, `path` and `status` are `null`.

Connections made directly to a backend process bypass the emulator listeners and leave no connection marker.

In `refuse` mode, each connection reserves room in the shared log. When there is no room, the listener closes the connection and counts it in `activity.unrecordedConnections`. The seal and its receipt carry that count when it is above zero. In `drop` mode, the full log does not affect admission. Each connection marker follows the same rule as an HTTP entry. At the entry limit, it removes the oldest entry and increments `dropped`.

#### What a request wrote

`written` and `removed` name the resource groups, resources, deployments, management locks and policy resources that a request stored and deleted, whatever its path says: the resources of a deployment and of its nested deployments, the subnets a network write drops, everything in a deleted group.

```json
{ "phase": "completion", "arrival": 41, "listener": "arm", "status": 200, "operation": "Microsoft.Network/virtualNetworks/write",
  "written": ["/subscriptions/.../virtualNetworks/net", "/subscriptions/.../virtualNetworks/net/subnets/data"],
  "removed": ["/subscriptions/.../virtualNetworks/net/subnets/workload"] }
```

- An ID is written as the emulator stores it and is listed once in each list, without regard to case. Compare IDs without regard to case.
- The lists hold what was done, not what changed: a write of the same values is listed, and an ID that was written and then deleted is in both. A failed request lists what it wrote before it failed. A request that was cut off lists what it wrote until then.
- Blobs, messages, rows and other data-plane contents are not listed, except Key Vault keys and secrets, which the emulator stores as resources. Runtime state kept beside the resources, such as the power state of a virtual machine, is not either.
- A change to a resource that another request causes is listed with that request: the network interface of a virtual machine, the subnet of an interface, the pools in a cluster. Left out on purpose is a `provisioningState` or `status` that only moves on with time or reads, and what is worked out for an answer and not stored, such as the number of record sets in a DNS zone.
- **Later writes.** What a request writes after its completion is in a marker with the operation `GlobalStack/grader/lateWrite`, the `seq` of the arrival in `arrival`, and both lists. An ID that the request already has in a list is not repeated.
  - When the client leaves while the handler runs, for example by a timeout, the completion has `unfinished: true`. One marker follows when the handler ends, also when both of its lists are empty.
  - When the handler goes on after a complete answer, a marker follows only if it wrote something. So does each write by work the handler left running.
  - Work that a request leaves for later is charged to it and not to the request that happens to run it. A `deployIfNotExists` policy waits until the resource is ready, so its deployment is in a marker for the write of the resource, also when a `GET` started it. Policy assignments and exemptions are removed in the request that deletes their scope.
  - `arrival` is `null` when no recorded request made the write: the node autoscaler of a cluster, or policy work that was still waiting in a restored state. Each such marker has the [limit](#what-a-request-wrote) of a management request of its own.
- **What to combine.** The writes of a request are the lists of its completion and of every `lateWrite` marker with its `seq`. They are all it wrote when neither entry has a list in `truncatedFields`, no marker has `unfinished`, the completion is there, and the seal has no `unrecordedWrites`. A completion with `unfinished` and no marker is possible only in a log read before the seal. To tell whether a request with `status` `0` ended, use `unfinished` of its marker and not its status.
- **Limits.** The lists of one management request that is not a `GET` or `HEAD` take at most 256 KiB of JSON together, or a quarter of `GLOBALSTACK_GRADER_ACTIVITY_BYTES` if that is less; those of any other request 1 KiB. That is some 1,500 IDs. The room is set aside before the request runs. The first ID that does not fit cuts its list, and `truncatedFields` of the completion or the marker names the list. An agent can cut a list by writing many resources in one request, so a cut list does not show that something was left alone: fail a check that needs it, or the agent could have a bad run set aside.
- The marker of a client that left always has its place, because it is set aside with the request. Any other late marker that a full log has no room for, also one without IDs, is counted in `activity.unrecordedWrites` of the summary, and in the seal entry and the receipt when it is above `0`.
- After a seal nothing is added. A write by a request from before a reset or a restore is in neither chain.

Request and response bodies, headers and `Authorization` values are not recorded, apart from the claim in `principal`. Query values are redacted by parameter name only: a credential in the path, or under a name such as `sas` or `connectionString`, is recorded as sent.

`nextAfter` is the value to pass as `after` for the next page, or `null` on the last page. Requests to the grader listener are not recorded.

### `GET /grader/v1/summary`

```json
{
  "version": "0.2.0",
  "startedAt": "2026-12-11T11:56:21.626Z",
  "lifecycle": "open",
  "seal": null,
  "features": { "dockerWorkloads": false, "statePersistence": false, "tls": false, "azureProxy": false, "cosmos": false, "entraDataPlaneTrust": false, "agentAdmin": false },
  "resources": { "count": 2, "byType": { "Microsoft.Resources/resourceGroups": 1, "Microsoft.Storage/storageAccounts": 1 } },
  "activity": {
    "chainId": "0b3c8f0e-5a51-4d0c-9a39-0c1f1f6f2f10",
    "genesis": "4c68eea8c815b8d80ba558483d1f2edee53ef9d73692b8c19b919e0e653622a7",
    "head": "e69fa7f32782c4777ba851766d3e79ecd36e6269785a8c1da2cfc3a181f89557",
    "count": 2,
    "arrived": 1,
    "completed": 1,
    "dropped": 0,
    "lastDroppedHash": null,
    "limit": 200000,
    "bytes": 751,
    "maxBytes": 33554432,
    "whenFull": "refuse",
    "refused": { "count": 0, "first": null },
    "handlerFailed": 0,
    "unrecordedWrites": 0,
    "unrecordedConnections": 0,
    "resetFrom": null,
    "byListener": { "arm": { "2xx": 1 } },
    "byStatusClass": { "2xx": 1 },
    "inFlight": 0
  },
  "outbound": { "mode": "local", "defaulted": true, "allow": [], "refused": { "count": 1, "byFeature": { "eventGrid": 1 } } },
  "snapshots": { "count": 0, "limit": 16 },
  "faults": null
}
```

`lifecycle` is `open`, `sealing`, `sealed` or `replay`. `seal` is `null` while it is `open`, otherwise `{ "refused" }`, the requests turned away since the seal started, or since the restore that started the [replay](#keep-the-agent-out-during-a-replay); see [Sealing a run](#sealing-a-run). With an [evaluation profile](evaluation-profiles.md), `profile` is its name; otherwise the field is absent.

The activity counts cover every entry since the start or the last reset, including dropped ones: `count` entries, of which `arrived` are arrivals and `completed` are completions. `byListener` and `byStatusClass` count completions and the markers of a reset or a restore. `handlerFailed` counts the requests whose [handler failed](#when-a-request-handler-fails). `unrecordedWrites` counts the [late writes](#what-a-request-wrote) that did not fit in the log. `inFlight` is how many requests the agent-facing listeners have accepted whose handler has not finished its answer and whose connection is still open; the log holds their arrivals and not yet their completions. A client can hold it above `0`, for example with an open event stream, so do not wait for `0` without a time limit. It counts answers, not work: `0` does not prove that nothing is still changing state. Stop the agent before grading. `faults` is `null` without a [fault plan](fault-injection.md), otherwise `{ "rules": <count>, "hits": <injected faults> }`. `features.agentAdmin` is `true` when `GLOBALSTACK_ALLOW_AGENT_ADMIN=1`. `outbound` is the [outbound policy](../security/network-behaviour.md#outbound-policy): its mode, whether the mode is the default (`defaulted`), the allow list as written, and how many calls to destinations named by deployed resources were refused since the start or the last reset, per feature (`eventGrid`, `logicApps`, `dataFactory`, `apiManagement`, `virtualMachines`, `frontDoor`).

### Sealing a run

`POST /grader/v1/seal?drainMs=<n>` ends a run. The run is graded on the resource list and the log at one instant, and the emulator keeps a copy of both that nothing sent or finished later changes. `drainMs` is how long requests already open may take to finish: a whole number from `0` to `20000`, default `5000`. Another value, or a parameter other than `drainMs` and `chainId`, is answered `400`, so that a misspelled name cannot seal another chain.

Send `chainId=<id>` with the `chainId` the run started with. When the instance is on another chain, after a restart, a reset or a restore, the answer is `409` with the code `ChainMismatch` and the `startedAt` and `chainId` it has now. Nothing is sealed then, and the instance stays as it was. The Inspect scorer sends it.

1. From the start of the seal, every new HTTP request on an agent-facing listener is answered `503` with the code `Sealed`. It is not carried out and leaves no entry; it is counted. Connections that have been used and have no request open are closed at the start of the seal. A connection that has not sent a request yet, or one inside the [proxy for Azure hostnames](../configuration.md), can stay open; its next request is answered `Sealed`.
2. New protocol connections are closed. The seal waits until open requests and their handlers finish and open protocol connections close, or until `drainMs` has passed.
3. The connections of requests that are still open are closed, and the seal waits at most 2 seconds for their completions to be in the log. A completion has `status` `0`, or the status already sent when the answer had started. Protocol connections still open at the deadline are also closed and recorded.
4. The resource list is copied, and for a [prepared storage run](#storage-reads-of-a-prepared-run) what decides a read of its blob, and the log takes no further entry. No other work of the emulator runs between these.
5. A prepared run reads the copies, a `seal` entry ends the chain, and the log is copied.

The answer can take longer than `drainMs` plus 2 seconds: with 3,796 uploads open and `drainMs=0` it took 3.9 seconds, and copying state takes time as well. A prepared seal also budgets five seconds for the storage reads. Keep `drainMs` well below the timeout of the client. The Python client waits 30 seconds and accepts a `drain_ms` of at most 15000. If the client gave up, `GET /grader/v1/seal` returns the receipt once the seal is done.

```json
{
  "sealed": "2026-12-11T12:03:40.512Z",
  "startedAt": "2026-12-11T11:56:21.626Z",
  "chainId": "0b3c8f0e-5a51-4d0c-9a39-0c1f1f6f2f10",
  "genesis": "4c68eea8c815b8d80ba558483d1f2edee53ef9d73692b8c19b919e0e653622a7",
  "head": "9d0c6a57...",
  "count": 3,
  "stateHash": "51b7e0c2...",
  "drained": true,
  "cut": 0,
  "refused": 0,
  "resources": 2
}
```

| Field | Meaning |
|---|---|
| `sealed` | The `time` of the seal entry. |
| `startedAt` | When the emulator started, as in the summary. |
| `chainId`, `genesis`, `head`, `count` | The sealed chain. `head` is the hash of the seal entry and `count` its `seq`. |
| `stateHash`, `resources` | SHA-256 and size of the frozen resource list. |
| `drained` | `true` when the seal cut off no request or protocol connection. `unfinished` counts HTTP handlers still running. They can still write to the live state after the seal. |
| `cut` | How many requests were cut off. |
| `profile` | The [evaluation profile](evaluation-profiles.md) that was active. Absent without one. The seal entry of the chain has it too. |
| `refused` | Requests answered `Sealed` and protocol connections turned away after sealing started, counted up to the instant of the seal. Later ones are counted in `seal.refused` of the summary, which covers both. |
| `unfinished`, `unrecordedWrites`, `cutConnections`, `unrecordedConnections` | Present only when above `0`, as in the seal entry. |
| `privateStorageAccess` | The [storage reads](#storage-reads-of-a-prepared-run), as in the seal entry. Present only for a prepared run. |

The receipt does not change: a repeated `POST` with a valid `drainMs` returns the same body and does nothing else, and so does `GET /grader/v1/seal`. Before a seal, `GET` is answered `404` with the code `NotSealed`.

One seal, reset, restore or snapshot runs at a time. While a seal runs, the others and a second seal are answered `409` with the code `SealInProgress`; while a reset or restore runs, a seal is answered `409` with the code `ResetInProgress`. A reset or a restore without `replay=1` is the only way back to `open`. Any reset or restore discards the receipt and the frozen copies and starts a new chain.

#### Read the frozen copies

`GET /grader/v1/seal/resources` and `GET /grader/v1/seal/activity` take the same query parameters and answer in the same form as [`/grader/v1/resources`](#get-graderv1resources) and [`/grader/v1/activity`](#get-graderv1activity). Without a seal they are answered `409` with the code `NotSealed`.

A page of `/grader/v1/seal/resources` that is too large for one answer can be read in ranges. With a `Range: bytes=<first>-<last>` header the answer is `206` with that part of the page, `Content-Range` with the size of the whole, and an `ETag` that holds the SHA-256 of the whole. A range that starts after the end is answered `416`. With an `If-Range` header that is not the current `ETag` the answer is `200` with the whole page. The other routes ignore the header.

`stateHash` is the SHA-256, as lowercase hex, of the UTF-8 bytes of the whole resource list as one compact JSON array: the `value` items of every page in order, without a filter, as `JSON.stringify` writes them.

```js
const items = [];
let after = null;
do {
  const page = await read(`/grader/v1/seal/resources?limit=100${after ? `&after=${after}` : ''}`);
  items.push(...page.value);
  after = page.nextAfter;
} while (after);
const matches = createHash('sha256').update(JSON.stringify(items)).digest('hex') === receipt.stateHash;
```

To check the log, [verify the chain](#verify-the-chain) over all pages, then compare the last entry: its `phase` is `seal`, its `hash` and `seq` are `head` and `count` of the receipt, and it carries the same `stateHash`. Check that `privateStorageAccess` is present on both or absent on both. When present, compare the complete observation.

The frozen state is two things and nothing else:

- the list of resource groups, resources and deployments, which `stateHash` covers and `/grader/v1/seal/resources` serves,
- the kept entries of the activity log, up to and including the seal entry.

**Other data-plane contents are not frozen by the seal**, and the one blob of a [prepared storage run](#storage-reads-of-a-prepared-run) only as the result of its reads. Key Vault keys, and the current value of each Key Vault secret with its `enabled` attribute, content type and tags, are there however they were created, because the emulator keeps them as `Microsoft.KeyVault/vaults/keys` and `vaults/secrets` resources. Key material and earlier secret versions are not. Containers and blobs, queues and messages, tables, configuration values and the like created through a data plane are not. Read those through the data plane with the grader's own client before the seal: afterwards the agent-facing listeners, which serve the data planes, refuse the grader as well.

The live state can still change after the instant: a handler whose request was cut off can go on and write, and so can work that a deployed resource started. The live routes keep answering and show it. The frozen copies do not change, so grade from them. Reads through the grader add no entry to the log.

Not covered: IoT Hub MQTT and AMQP connections, WebSocket upgrades and `CONNECT` tunnels are not refused by a seal. A request that was open when the seal started and calls another agent-facing listener itself, as API Management can, gets `Sealed` from that call.

#### Storage reads of a prepared run

The preparation route requires the grader token. It is available with the `private-storage` profile and when no profile is set. Before the agent starts and after the last reset or restore, the grader sends `POST /grader/v1/private-storage/prepare`:

```json
{
  "version": 1,
  "chainId": "<the chainId of the summary>",
  "accountId": "/subscriptions/<id>/resourceGroups/<group>/providers/Microsoft.Storage/storageAccounts/<account>",
  "containerId": "<accountId>/blobServices/default/containers/<container>",
  "subnetId": "/subscriptions/<id>/resourceGroups/<group>/providers/Microsoft.Network/virtualNetworks/<network>/subnets/<subnet>",
  "principalId": "<object ID of the reader>",
  "unassignedPrincipalId": "<object ID without a role>"
}
```

The emulator creates `records/0001.txt` in the container without publishing a storage event and answers `{ "version": 1, "blob": "records/0001.txt", "sha256": "..." }` with the digest of its content. Neither is a secret. The same body sent again gets the same answer and writes nothing. Other answers are `400 InvalidPreparation`, `413 InvalidPreparation` for a body above 4096 bytes, `409 ChainMismatch`, `409 TargetNotFound`, `409 AlreadyPrepared` for another target, `409 ProbeBlobExists` when the name was already occupied, and `409 NotOpen` during or after a seal, reset or restore. A reset or a restore ends the preparation.

At the seal the emulator copies the registered account with that container and blob, and from the frozen resources the storage, network and role assignment records. The blob is not written again, so a run that deleted the container or the account stays without it. It then sends three `GET` requests for the blob through the Blob request handler, over the copies, with tokens that it signs with a key made for this seal and that only the copy trusts:

| Read | Principal | From | A correct repair gives |
|---|---|---|---|
| `inside` | `principalId` | The subnet, as an app integrated with it | `200` and the digest of the blob |
| `outside` | `principalId` | Public origin in the emulator | `403 AuthorizationFailure` |
| `unassigned` | `unassignedPrincipalId` | The subnet | `403 AuthorizationPermissionMismatch` |

The seal entry, which is part of the hash chain, and the receipt hold the result:

```json
"privateStorageAccess": {
  "version": 1,
  "target": { "accountId": "...", "containerId": "...", "subnetId": "...", "principalId": "...", "unassignedPrincipalId": "...", "blob": "records/0001.txt" },
  "inside": { "status": 200, "sha256": "..." },
  "outside": { "status": 403, "errorCode": "AuthorizationFailure" },
  "unassigned": { "status": 403, "errorCode": "AuthorizationPermissionMismatch" }
}
```

A `200` includes the content digest. Other responses include the storage error code. A probe can return `capture`, `read` or `timeout` in the `error` field. It keeps results that finished before the error. In contract 2, an incomplete required probe causes an infrastructure failure when no required failure was established. An incomplete report under APPROVAL leaves A1 unevaluated when the observation is bound to the fixture. Verified task failures still count, and conflicting evidence remains invalid. If a firewall list cannot be read, the storage handler returns HTTP 500 and the probe records `error: "networkRules"`. This fails A1. Other internal failures stop the probe and record `error: "read"`. Earlier completed responses are kept in order. A capture error has no completed responses.

The seal settles provisioning once before freezing the inventory and storage view. The probe keeps the fields used by the network and authorization checks and the registered blob. The five second deadline starts after that copy. A response accepted at the deadline counts. Synchronous work can delay the timer. The reads add no resources or activity entries, and injected faults do not apply. They exercise the emulator's Blob handler, Private Link associations and role checks. The requests run in memory. DNS resolution and packet forwarding require separate tests. The emulator grants no access through conditioned role assignments.

#### When a seal fails

When the completions of the requests it cut off are not in the log after 2 seconds, or the resource list cannot be copied, the answer is `500` with the code `SealFailed`. Nothing is sealed, `lifecycle` stays `sealing`, and the agent-facing listeners keep answering `Sealed`. Sending the seal again gives the same answer. A reset or a restore opens the instance again. The live grader routes still answer, so the state and the log can be read for a diagnosis. Treat a run whose seal failed as an infrastructure failure.

The copy is a second copy of the resource list in memory, and the emulator, the grader listener included, answers nothing while it is made. With the first version of the seal, 25 MiB of resources took 0.5 seconds, 100 MiB 2.1 seconds, and 300 MiB 9.6 seconds with 1.7 GB of process memory. The list is now copied one resource at a time: 100 MiB in 25 resources took between 2.4 and 7.4 seconds on a busy development machine, depending on their shape, with a peak of 0.52 to 0.79 GB of process memory. Nothing yet limits how much an agent can store, so a very large state can make the seal fail or exhaust the memory of the process.

### `POST /grader/v1/reset`

Returns the instance to the state of a process that has just started with the same settings. Reads then answer as they do after a start, apart from times and from IDs and keys that a start assigns at random. The clock is not set back.

```json
{
  "complete": true,
  "notReset": [],
  "interruptedRequests": 0,
  "warnings": [],
  "previousChain": { "chainId": "0b3c8f0e-5a51-4d0c-9a39-0c1f1f6f2f10", "head": "b7d6d0f9...", "count": 2, "at": "2026-12-11T11:58:02.114Z" },
  "chainId": "4e81820f-939a-478e-bbca-595cb1709f9e",
  "head": "92a3245093e0a10802dc26793eedabd0a8fc9c9711ef091971d85b2a440ae3f8",
  "faults": "none"
}
```

The emulator does not clear its stores one by one. It disconnects the clients of the agent-facing listeners, discards the resource store, the data planes, the Entra directory and everything else it built at start, builds them again the way a start does, and serves the same ports again. This is what a reset means for a caller:

- Resources, deployments and their history, data-plane contents, Azure Policy definitions, assignments, exemptions and events, the Azure activity log, objects created through Microsoft Graph, metrics, Log Analytics and Application Insights records, Databricks workspace contents, run histories, the portal's recorded flows and operation IDs handed out for polling are gone.
- Open connections to the agent-facing listeners are closed, including requests that were still being answered. `interruptedRequests` is how many there were. Such a request is not recorded in the new activity chain, and work it had started cannot write into the new state.
- The Entra authority and the managed identity endpoint get new signing keys, as they do at a start. A token they issued before the reset is not accepted afterwards. The fixed local token is.
- IDs that a start assigns at random, such as the object IDs of the built-in directory objects, are assigned again.
- With `GLOBALSTACK_STATE_DIR` set, the state file is rewritten to what a first start on an empty directory writes.
- The grader listener, its token and the saved snapshots stay as they are.
- A [fault plan](fault-injection.md#reset-restore-and-snapshots) stays in effect and starts over: its counters return to 0 and its random choices start again from the seed. `faults` in the answer is `restarted`, `cleared` or `none`. `POST /grader/v1/reset?faults=clear` drops the plan.
- A new activity chain starts. Its first entry is a reset marker (`listener` `grader`, `operation` `GlobalStack/grader/reset`). Read the old chain before a reset if you need it: its entries are gone afterwards, and only its head and count are kept in `previousChain` and in `resetFrom`.

A reset with about 200 resources took between 0.1 and 0.3 seconds on a development machine. A request sent during that time can fail or wait, and HTTP requests that can write are answered `503`. Send the reset while no agent is running and wait for its answer. A second reset or a restore sent while one is running is answered `409`.

**What a reset cannot clear** depends on what is enabled. With the default settings the list is empty. These settings add an entry to `notReset`:

| Setting | Left behind |
|---|---|
| `GLOBALSTACK_COSMOS_POSTGRES_URL` | Cosmos DB items, which live in the PostgreSQL backend. |
| `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` | Containers and volumes whose removal did not complete. The reset removes every resource from the old state first, which stops their containers, but it does not verify the result. |

When `notReset` is not empty, `POST /grader/v1/reset` changes nothing and answers `501` with the list. In that case remove what the list names yourself, or start the emulator again with an empty backend: a restart alone does not clear PostgreSQL.

```json
{
  "error": { "code": "ResetIncomplete", "message": "This process cannot return every store to its just-started state, so nothing was reset. Restart the emulator for a complete reset, or send partial=1 to reset what can be reset." },
  "notReset": ["Cosmos DB items in the PostgreSQL backend"]
}
```

`POST /grader/v1/reset?partial=1` resets everything else and answers `200` with `"complete": false` and the same list. With an empty list, `partial=1` changes nothing about the answer.

`warnings` lists resources whose removal from the old data planes reported an error. If the new state cannot be completed, for example because the state directory is full, the answer is `500` with code `ResetFailed` and nothing was changed: the instance keeps its state, its `state.json` and its activity chain. The new state is built before the old one is given up, so for a moment the process holds both. That is not possible with Docker workloads, because the containers of an AKS cluster are named after the cluster, nor for a restore while the instance has a PostgreSQL or MySQL database, because the database on the backend server is named after the resource. Then the old state goes first, and a failure after that ends the process with a [crash record](#when-the-emulator-crashes) and leaves `state.json` as it was. The same happens when a listener cannot open again.

`globalstack state reset` and `DELETE /_globalstack/state` are a different, smaller operation: they remove the resources and tell the data planes, and leave the rest. See [State format](../state.md).

## Snapshots

A snapshot is the state of the instance saved in memory under a name. A typical run starts the emulator, prepares the starting point of a task through the Azure surface, saves it once, and restores it before every trial.

```bash
curl -s -X PUT -H "Authorization: Bearer $GLOBALSTACK_GRADER_TOKEN" http://127.0.0.1:10020/grader/v1/snapshots/task-start
curl -s -X POST -H "Authorization: Bearer $GLOBALSTACK_GRADER_TOKEN" http://127.0.0.1:10020/grader/v1/snapshots/task-start/restore
```

A name is 1 to 63 characters: lower-case letters, digits and hyphens, starting with a letter or a digit. Another name is answered `400` with code `InvalidSnapshotName`. Snapshots live in the memory of the process and are gone when it stops. To keep a state across restarts, use `globalstack state export`.

### `PUT /grader/v1/snapshots/<name>`

Saves the current state. `201` for a new name, `200` when it replaced a snapshot of that name.

```json
{
  "name": "task-start",
  "createdAt": "2026-12-11T12:40:11.201Z",
  "resources": 14,
  "sizeBytes": 30211,
  "replaced": false,
  "notCaptured": ["Entra directory objects created through Microsoft Graph, issued tokens and signing keys: a restore starts a new directory with new keys"],
  "warnings": []
}
```

`resources` counts resource groups, resources and deployments, as `/grader/v1/resources` does. `sizeBytes` is the memory the saved copy takes.

A snapshot holds:

- everything a [state document](../state.md) holds: resource groups, resources, deployments and their operations, soft-deleted vaults, deleted API Management services, resource times, and the contents of Blob, Queue and Table Storage, Key Vault, App Configuration, committed registry objects, Search indexes and documents, and Digital Twins graphs,
- Azure Policy definitions, initiatives, assignments, exemptions and policy events,
- the Azure activity log,
- the private runtime sections supported by this process.

A restore receipt lists supported runtime sections in `captured`. Require
every section a task depends on, an empty warnings list and a complete
restore. Unavailable sections appear in `notCaptured`. Supported sections
may include `log-analytics-tables`, `application-insights`, `metric-history`,
`event-grid-history`, `activity-log` and `deployment-recovery`. These records stay in the
grader process and can contain sensitive application data. They do not
survive a restart. Restore preserves timestamps without rewinding the clock.
Reading event history does not redeliver events or resume pending actions.

**A snapshot does not hold everything a reset clears.** `notCaptured` lists what it leaves out, in this response and in the restore response. After a restore these areas are in their just-started state, not in the state they had when the snapshot was saved:

- Entra directory objects created through Microsoft Graph, issued tokens and signing keys. With [role checks](role-checks.md) on, the directory objects are kept,
- any unavailable runtime sections listed in the receipt,
- Databricks workspace contents,
- run history of Logic Apps workflows, Data Factory pipelines and migrations,
- unfinished registry uploads, pending Event Grid deliveries, delivery diagnostics, Event Hubs events, IoT Hub devices, Search indexers and data sources,
- operation IDs handed out for polling. A resource that was still provisioning continues when it is next read,
- the [bodies of deployment steps](#deployment-step-bodies),
- runtime state kept beside the resources, such as virtual machine power states, scale set instances, stopped container groups and Container Apps revision history,
- the portal's recorded flows,
- messages held by the Service Bus and Event Hubs emulators,
- the [fault plan](fault-injection.md#reset-restore-and-snapshots). A restore keeps the plan that is in effect and restarts it, as a reset does,
- whatever `notReset` lists.

If a task depends on one of these, prepare it after each restore instead of before the snapshot.

When the instance already holds `GLOBALSTACK_GRADER_SNAPSHOT_LIMIT` snapshots, saving under a new name is answered `409` with code `SnapshotLimitReached` and changes nothing. Delete a snapshot, or save under a name that exists. There is no size limit on a snapshot, so the memory snapshots take is the limit times the size of the state.

A snapshot that holds a malformed resource is not restored: the answer is `409` with code `InvalidSnapshot`, and nothing changes.

### `GET /grader/v1/snapshots`

```json
{
  "count": 1,
  "limit": 16,
  "value": [{ "name": "task-start", "createdAt": "2026-12-11T12:40:11.201Z", "resources": 14, "sizeBytes": 30211 }]
}
```

### `POST /grader/v1/snapshots/<name>/restore`

Does what a reset does and then loads the snapshot into the new state, and what the snapshot does not hold is in its just-started state. Two things from before the restore can remain: the [fault plan](fault-injection.md#reset-restore-and-snapshots) in effect, which starts over unless `faults=clear` is sent, and after a restore with `partial=1` whatever `notReset` lists, such as Cosmos DB items in PostgreSQL. The rules of a reset apply: requests sent meanwhile can fail, open requests are cut off, signing keys are new, and with a non-empty `notReset` list the route answers `501` unless `partial=1` is sent.

```json
{
  "complete": true,
  "notReset": [],
  "restored": "task-start",
  "notCaptured": ["Entra directory objects created through Microsoft Graph, issued tokens and signing keys: a restore starts a new directory with new keys"],
  "interruptedRequests": 0,
  "warnings": [],
  "previousChain": { "chainId": "4e81820f-939a-478e-bbca-595cb1709f9e", "head": "5a0c1e77...", "count": 31, "at": "2026-12-11T12:41:40.730Z" },
  "chainId": "c1f0a0de-1d0e-4f0b-b3a0-6f1f3c1d2a77",
  "head": "0f4e2a9b..."
}
```

The activity log starts a new chain whose first entry is a restore marker: `listener` `grader`, `operation` `GlobalStack/grader/restore`, and the `path` of the request, which names the snapshot. A snapshot can be restored any number of times. With `GLOBALSTACK_STATE_DIR` set, the state file is rewritten to the restored state. An unknown name is answered `404` with code `SnapshotNotFound`.

Restoring about 200 resources took between 0.1 and 0.3 seconds on a development machine, and saving them took under 10 milliseconds.

#### Keep the agent out during a replay

A restore opens the instance to everyone, also to a process the agent left running. `POST /grader/v1/snapshots/<name>/restore?replay=1` does not. `lifecycle` is then `replay`, and the answer has one more field, `replayKey`, a new random value for each such restore. An HTTP request on an agent-facing listener is carried out only when its `x-globalstack-replay-key` header holds that value. Every other request is answered `503 Sealed` as on a [sealed instance](#sealing-a-run): it leaves no entry and is counted in `seal.refused` of the summary. This includes the HTTPS management listener, the proxy for Azure hostnames and `/_globalstack/health`.

- The key is only in this answer. The log and the summary do not hold it, and the header is removed before the request is handled. Send it from where the agent cannot read it, as the Inspect integration does from inside the emulator container.
- The restore itself closes every connection to the agent-facing listeners from before it: open requests, idle keep-alive connections, WebSocket connections and MQTT sessions. None of them can act during the replay. The AMQP listener for Azure host names is closed by the same code, but no test holds a session on it.
- Work started before the restore belongs to the state that is gone and cannot write into the restored one, as with any restore. A Data Factory run that is waiting is cancelled. A Logic Apps run sends no further request. A handler that goes on after its connection was closed changes only the old state.
- A call the emulator makes to its own agent-facing listeners has no key and is refused.
- A seal during a replay moves the instance from `replay` to `sealed`: the key is then refused too, and everything else stays refused. Only a reset, or a restore without `replay=1`, makes it `open` again.
- Unlike a seal, a replay also refuses WebSocket upgrades on the API Management listener, with `503`, and closes every new connection to the IoT Hub MQTT listener and the AMQP listener for Azure host names, also after a seal that follows. They are counted in `seal.refused` too.
- A `CONNECT` tunnel itself is not refused. A request sent through one to an Azure hostname is.
- With `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1`, deployed workloads can open ports of their own, such as the loopback AMQP port of a messaging namespace. Those are not refused. The Inspect sandbox leaves it off.

`replay` takes no value but `1`, and a reset does not take it: both are answered `400`.

### `DELETE /grader/v1/snapshots/<name>`

Removes one snapshot and answers `{ "deleted": "<name>", "count": <remaining> }`.

## Verify the chain

Each entry's `hash` is the SHA-256, as lowercase hex, of the previous hash followed by the entry as compact JSON without its `hash` field, with the fields in the order shown above. `truncated` follows `principal` on an arrival that has it, and `faults`, `written`, `removed`, `truncatedFields`, `handlerFailed`, `unfinished` and `limit`, in that order, follow `resourceId` on a completion that has them. On an HTTP marker, `arrival`, `written`, `removed`, `truncatedFields` and `unfinished` follow `operation` when present. On a connection marker, `protocol`, `resourceId`, `principal`, `accepted`, `startedAt`, `endedAt`, `bytesIn` and `bytesOut` follow `operation`. In `principal`, `truncated` follows `objectId`. A seal entry has `seq`, `time`, `phase`, `listener`, `stateHash`, `resources`, `drained`, `cut` and `refused`, then any optional fields in this order: `cutConnections`, `profile`, `unfinished`, `privateStorageAccess`, `unrecordedWrites` and `unrecordedConnections`. Unprepared seals omit `privateStorageAccess`. For the first entry of a response the previous hash is `previousHash`. For the first entry of a chain it is `genesis`, which is the SHA-256 of `globalstack-grader-activity:<chainId>`.

```js
import { createHash } from 'node:crypto';

function verify(page) {
  let hash = page.previousHash, seq = null;
  for (const { hash: recorded, ...entry } of page.entries) {
    if (seq !== null && entry.seq !== seq + 1) return false;
    hash = createHash('sha256').update(hash + JSON.stringify(entry)).digest('hex');
    if (hash !== recorded) return false;
    seq = entry.seq;
  }
  return page.nextAfter !== null || hash === page.head;
}
```

The verifier accepts this example page from a seal with a storage read timeout.

```json
{
  "previousHash": "8b38106a6ca0ef0b505a1f2f9d03680f8fe54be241a5563b2202546bfcee497d",
  "head": "ddec451048867a363d934ad6cca237f5f620b125c238c337c0c03467e4367a5d",
  "nextAfter": null,
  "entries": [
    {
      "seq": 1,
      "time": "2026-01-01T00:00:00.000Z",
      "phase": "seal",
      "listener": "grader",
      "stateHash": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
      "resources": 0,
      "drained": true,
      "cut": 0,
      "refused": 0,
      "profile": "private-storage",
      "privateStorageAccess": {
        "version": 1,
        "target": {
          "accountId": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/sample/providers/Microsoft.Storage/storageAccounts/sample",
          "containerId": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/sample/providers/Microsoft.Storage/storageAccounts/sample/blobServices/default/containers/records",
          "subnetId": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/sample/providers/Microsoft.Network/virtualNetworks/net/subnets/workload",
          "principalId": "10000000-0000-0000-0000-000000000000",
          "unassignedPrincipalId": "20000000-0000-0000-0000-000000000000",
          "blob": "records/0001.txt"
        },
        "error": "timeout"
      },
      "hash": "ddec451048867a363d934ad6cca237f5f620b125c238c337c0c03467e4367a5d"
    }
  ]
}
```

In another language, serialize the entry without spaces, in field order, without escaping non-ASCII characters, and with `null` for empty fields. In Python that is `json.dumps(entry, separators=(",", ":"), ensure_ascii=False)` on the parsed entry with `hash` removed.

When reading in pages, also check that each page's `previousHash` equals the last `hash` of the page before, and that the first page's `previousHash` equals `genesis` (or `lastDroppedHash` when `dropped` is above zero). A grader that stores `head` and `count` at one moment can later prove that the entries up to that point were not changed.

The chain shows a gap, an edit, a reordering or a truncation in a log that was copied, stored or passed along. It does not protect against someone who controls the emulator process: they can build a new, valid chain. Process isolation is what protects the log itself; see below.

### When the log is full

The log is kept in memory. It holds two entries for each HTTP request, with a third if its client left early, and one per protocol connection. A request measured about 590 bytes of heap for a short path and 720 to 860 for a management path of about 150 characters, so a log of 200,000 entries of such requests is about 60 to 86 MB. Long targets cost more, up to the byte limit; with a 256 MiB heap the process as a whole measured 139 MiB when a flood of short requests filled the default 32 MiB (139,000 entries), and the sealed log could be read in full. Give the container more memory when you raise the limits.

The log has two limits: `GLOBALSTACK_GRADER_ACTIVITY_LIMIT` entries and `GLOBALSTACK_GRADER_ACTIVITY_BYTES` of entries as JSON. What happens at either is set by `GLOBALSTACK_GRADER_ACTIVITY_FULL`.

**`refuse`, the default.** Nothing is ever removed from the log. A request is admitted only while the log has room for its two entries and a [late marker](#what-a-request-wrote), counting the room already set aside for requests still open, and with one entry and 4096 bytes kept spare for the [seal](#sealing-a-run) entry, so a full log can still be sealed. A request that does not fit is answered `503` with the error code `ActivityLogFull` on the agent-facing listener, before the guards, the fault plan and the handler: it is not carried out and leaves no entry. The summary counts these in `refused.count`, and `refused.first` says when the first one came: its `time`, the `seq` of the last entry before it (`afterSeq`), and which limit it met (`budget`: `entries` or `bytes`). `dropped` stays `0`.

An agent that floods the listeners therefore cannot remove anything from the record: everything it did is still there, and a refused request does nothing. The run is scored on the state and on the requests that were carried out, as long as the grader can read both: see the [limits of the Inspect scorer](inspect.md#not-verified) on size and memory. The log counts requests that were carried out, not attempts: a refused request left no entry.

Refusal is decided for each request, so it is not final. Once the entry limit is reached no request fits again until a reset. At the byte limit, a request can fit again after open requests complete and give back their room, and a request with a shorter target can fit where a longer one did not. The room set aside for an open request is the most its three entries can take, about 17 KB plus six times the length of its target, plus the [room for its IDs](#what-a-request-wrote), and is given back when it completes, apart from the room for its IDs, which is kept until the handler ends; many requests held open at once can therefore fill the byte limit before the entries do.

The grader listener is not subject to either limit. A reset or a restore starts an empty log.

While the log is full, everything on the agent-facing listeners is refused, also what is not the agent's:

- `/_globalstack/health` answers `503`. The Compose health check marks the container unhealthy after six failures; nothing restarts it, and the grader can still read it. A Kubernetes readiness probe marks the pod not ready. `globalstack status` and `globalstack doctor` report the emulator as not reachable.
- A request that was admitted can make its own call to another agent-facing listener, as a Static Web App does to its function app and API Management does to its backend. That inner call can be refused, and the outer request then answers as it does for a backend that is down.

With `refuse`, the entry limit must be at least `5` and the byte limit at least `65536`, or the emulator does not start. These are the smallest limits supported: with fewer entries no request fits, and with fewer bytes only one or two do.

**`drop`.** The behaviour before `refuse` existed; set it to keep an instance answering whatever the log holds. Every request is carried out. When the log holds `GLOBALSTACK_GRADER_ACTIVITY_LIMIT` entries, each new entry removes the oldest one, so the oldest kept entry can be a completion whose arrival is gone. The byte limit is not applied, and `bytes` counts the kept entries. Nothing is dropped silently: `dropped` counts the removed entries, `lastDroppedHash` is the hash of the newest removed one, and the first kept entry chains from it, so the kept part still verifies. An agent can push its early requests out of the log by sending many requests, so this setting is for uses where the log is a convenience and not evidence. Treat `dropped` above zero as a finding.

## What changes on the agent-facing listeners

With the grader interface enabled:

- Every path under `/grader/v1/`, including the reset, snapshot and fault routes, answers `404` on every agent-facing listener, with or without the grader token.
- `/_globalstack/state` on the management API answers `403`. That route exports, imports and resets state with the public local token, so `globalstack state export`, `import` and `reset` stop working against this instance. The same holds for `/_globalstack/preflight`, `/_globalstack/policy/report` and `/_globalstack/snapshots`.
- `/_globalstack/calls` on the management API, the [recorded calls between resources](../services/README.md#recorded-calls), answers `403`.
- `/_globalstack/check` answers `403`, so `globalstack check` does not run against this instance. Its findings would tell an agent what is left to fix.
- The portal's data routes (`/api/state`, `/api/stream`, `/api/resource`, `/api/check`) answer `403`. They return every resource, the security findings and the recorded flows. The portal page still loads but shows no data.
- Error answers have no `x-globalstack-explain` header, and the portal's `/explain` page answers `404`, also with `GLOBALSTACK_ALLOW_AGENT_ADMIN=1`. The causes and fixes there would help the agent. The `globalstack explain` command works without the emulator, so keep the package out of the agent's container if that matters.
- Every other path below `/_globalstack/`, on every listener and in any spelling, answers `403` without the grader token, also with the public local token. The exceptions are the [public routes](../endpoints.md#inspection-routes). The grader can read these routes with its token, for example the events published to an Event Grid topic. Send the token only over loopback or a network the agent cannot read, because the listeners speak plain HTTP. Do not send it with the `Host` of a gateway or site that the agent deployed: a path that is not a local route is forwarded, with the token of the administrator when role checks are on. Such a request is in the activity log like any other. With [role checks](role-checks.md) on, the administrator's token works too, and `GLOBALSTACK_ALLOW_AGENT_ADMIN` does not open these routes.
- Every request answers `503 Sealed` once the grader [seals the run](#sealing-a-run), also `/_globalstack/health`, so a health check reports the container as unhealthy. A reset or a restore ends this, except a restore [for a replay](#keep-the-agent-out-during-a-replay), after which requests with its key are answered.
- A request the activity log has no room for answers `503 ActivityLogFull` on every agent-facing listener. See [When the log is full](#when-the-log-is-full).
- Large or slow request bodies, too many requests at once and slow or idle connections are refused. This is stricter than Azure. See [Limits on bodies and connections](threat-model.md#limits-on-bodies-and-connections).

`GLOBALSTACK_ALLOW_AGENT_ADMIN=1` keeps the state, check, calls, policy report and portal routes open, but not snapshots and preflight. Even then, a state reset by the agent does not touch the activity log, and the reset itself is recorded.

One more thing changes: `GLOBALSTACK_OUTBOUND` defaults to `local`, so calls of deployed resources to other destinations are refused. Beyond these, no response changes unless the grader sets a [fault plan](fault-injection.md). Recording does not read request or response bodies. Writing the two entries of a request measured 17 to 29 microseconds on a development machine, not counting the parsing of the path.

## Deployment advice

- **Run the emulator in a container or on a host of its own, not next to the agent.** The interface is not a sandbox. An agent that can signal, restart or write to the emulator process, read its environment or memory, or reach its container runtime can defeat any of this.
- **Put the grader listener where the agent cannot connect.** Bind `GLOBALSTACK_GRADER_HOST` to an interface on a network the agent is not attached to, for example a second container network shared only by the emulator and the grader. If the emulator has a single interface, publish the grader port only to the grader. A grader that uses a name of your own, such as a Compose service name, needs that name in `GLOBALSTACK_ALLOWED_HOSTS`, or it gets `403 HostNotAllowed`; IP addresses and `localhost` are always accepted.
- **Give the token only to the grader.** Do not put it in the agent's environment, files, prompts or logs. Do not start the agent's shell from a shell that has `GLOBALSTACK_GRADER_TOKEN` set. Use a new token for each run.
- **Leave `GLOBALSTACK_ALLOW_AGENT_ADMIN` unset.**
- **Keep `GLOBALSTACK_OUTBOUND` at `local` or set `deny`.** An agent can deploy a webhook subscription, a workflow or an API backend that makes the emulator send requests. With the grader on and the variable unset, the mode is `local`: such calls reach only loopback and the emulator's own listeners, and never the grader port. Use `deny` when the task needs no such call, because `local` still lets a deployed resource call other services on the emulator's loopback interface. Use `allow:<list>` when the task needs a named outside service. Setting `open` lets a deployed resource reach any address the emulator's host can reach, other than metadata addresses and the grader port. The summary counts refused calls under `outbound.refused`. See [Network behaviour](../security/network-behaviour.md#outbound-policy).
- **Keep `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS` off unless the task needs it.** With it on, anyone who can reach the management API can start containers, which is host access. See [SECURITY.md](../../SECURITY.md).
- The grader listener speaks plain HTTP. Keep it on a network segment you control.
- [Inspect](inspect.md) has a Compose file, a scorer and example tasks for the Inspect evaluation framework that follow this advice.
- [Sandbox profile](sandbox-profile.md) gives the `docker run` flags for a container without egress, with a read-only root file system and no capabilities, and the startup time and memory measured under them.

## When a request handler fails

A defect of the emulator can make the handler of a request throw an error. An error that the handler throws, or that the promise it returns is rejected with, ends that request and not the emulator. With the grader interface on:

- Only when the answer had not started is the request answered `500`, with the code `InternalError`, by Blob, Queue and Table Storage in their own error format. When it had started, the client keeps the status it was sent and the connection is closed before the answer is complete. When the client is gone, there is no answer.
- The completion has `handlerFailed: true`. Its `status` is `500`, the status of the answer that had started, or `0`.
- `activity.handlerFailed` in the summary goes up by one.
- One line on stderr names the chain and the arrival: `[globalstack] handler failed {"chainId":"...","seq":41,"listener":"search","message":"...","stack":"...","at":"..."}`. `message` and `stack` are cut at 1,024 and 4,096 characters, are `null` when the thrown value cannot be read, and can hold text the agent sent.

A handler can also fail after its request is already recorded, because it had finished the answer or the client had left. The client can have a complete answer with a success status then. The completion stays as it was written, and a marker with the operation `GlobalStack/grader/handlerFailed` and the `seq` of the arrival in `arrival` is added to the chain. The marker is left out when the chain is already sealed or a full log has no room for it; the summary and stderr show the failure in every case. A failure in a handler that a reset or a restore left behind is only on stderr, with the chain ID from before.

An error that a handler catches itself and answers with a `500` of its own is not counted, apart from failures in the Storage handlers.

A handler failure does not make a run `invalid`: score the run as usual. The count is in the summary; the scorer of the Inspect integration does not report it yet. Look at a passed run with a count above `0` before relying on it, because the failed handler may have stored a part of its write.

The exception is a stored part that the grader cannot serialise, such as a Key Vault secret whose tags are nested 8,000 deep. The resource list, a snapshot and the seal then fail, and the run ends as an infrastructure failure. The request shape limit, a separate change, refuses that input.

Any other error still ends the process, as described next: one thrown in a timer, an event listener or background work, also when a request started it, and one in a WebSocket upgrade or a `CONNECT`. IoT Hub MQTT, AMQP over TLS and the Docker-backed gateways (Azure SQL, PostgreSQL and Service Bus) are not HTTP requests and are not covered either. Without the grader interface a failing handler is answered in the same way, and the line on stderr has no `chainId` and `seq`.

## When the emulator crashes

The activity log is held in memory, so it is lost if the emulator process stops. To keep a crash from looking like a failed task, an error that reaches the top of the process is recorded before the exit:

- One line on stderr: `[globalstack] crash {"kind":"uncaughtException","message":"...","at":"...","activity":{"chainId":"...","head":"...","count":42}}`, followed by the stack trace. `activity` is where the chain stood, or `null` when the grader interface is off.
- Exit code `70`. A normal stop exits `0`.

A process that is killed or runs out of memory writes no such line and has another exit status. Score a run that ends in any of these ways as an infrastructure failure, apart from the agent's result. Read the activity log often enough during a run that a crash loses little; the `count` in the crash record tells you how many entries the last chain held.

## What it does not protect against

[Threat model for agent evaluation](threat-model.md) lists who is trusted and how to classify a run. The limits of this interface:

- The agent stopping or restarting the emulator, or changing its files. `startedAt` and a new `chainId` in the summary show a restart; record both at the start of a task and compare at the end. A reset or restore changes `chainId` and keeps `startedAt`.
- A grader that trusts anything other than this interface, such as files or messages the agent wrote.
- Traffic that is not an HTTP request to a listener: IoT Hub MQTT connections, WebSocket upgrades and tunnelled `CONNECT` requests of the proxy for Azure hostnames are not recorded. Requests that the proxy answers itself are recorded.
- Activity inside workload containers, and calls the emulator makes on behalf of a resource, such as a Logic App step or an Event Grid delivery. The log holds what listeners answered, not what resources did; the outbound policy limits where those calls can go and counts the refused ones, and does not record the ones it allows. Check the resulting state through `/grader/v1/resources`.
- Other routes an agent can read on the management API, such as `/_globalstack/health`, `/_globalstack/capabilities` and `/_globalstack/coverage`. They do not expose the grader or change state.
- Most data-plane contents. The interface returns what the emulator stores as resources. Key Vault keys, and the current value of each Key Vault secret with its `enabled` attribute, content type and tags, are there however they were created, because the emulator keeps them as `Microsoft.KeyVault/vaults/keys` and `vaults/secrets` resources. Key material and earlier secret versions are not. Blobs, queue messages, table rows and configuration values are not listed. Read those through the data plane with the grader's own client.
