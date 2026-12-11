# Grader interface

The grader interface is a separate listener for evaluations in which an AI agent uses GlobalStack as its cloud. The agent works against the Azure surface: the management API and the data-plane ports. A grader then needs to know what really happened, from a source the agent cannot reach, read or change. Asking the agent, or reading output the agent produced, is not such a source.

The interface gives a grader three things:

- the stored resources, read from the emulator's own store,
- an activity log of every HTTP request the agent-facing listeners answered, with a hash chain,
- a way to return the instance to an empty state between tasks.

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
| `GLOBALSTACK_GRADER_ACTIVITY_LIMIT` | `100000` | Most activity entries kept in memory. See [When the log is full](#when-the-log-is-full). |
| `GLOBALSTACK_ALLOW_AGENT_ADMIN` | unset | `1` keeps the state and portal routes open on the agent-facing listeners. See [What changes on the agent-facing listeners](#what-changes-on-the-agent-facing-listeners). |

`globalstack start` prints the grader URL with the other endpoints. The health response at `/_globalstack/health`, which the agent can read, does not list it. `--random-ports` does not turn the interface on and does not move a port you set; use `GLOBALSTACK_GRADER_PORT=0` for a free port. `globalstack doctor` checks the grader port when the variable is set.

Every request needs `Authorization: Bearer <token>`. Without it, or with another value, the answer is `401` for any path. The token is compared in constant time.

```bash
curl -s -H "Authorization: Bearer $GLOBALSTACK_GRADER_TOKEN" http://127.0.0.1:10020/grader/v1/summary
```

## Routes

All routes answer JSON. An unknown path is `404` and a wrong method is `405`.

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
  ]
}
```

`properties` is the stored object, so it can hold secrets such as app settings. This is one reason to keep the token away from the agent.

### `GET /grader/v1/activity`

The requests the agent-facing listeners answered since the start or the last reset, oldest first. `after=<seq>` returns entries with a higher sequence number. `limit=<n>` returns at most `n` entries (default 1000, at most 10000).

```json
{
  "chainId": "0b3c8f0e-5a51-4d0c-9a39-0c1f1f6f2f10",
  "genesis": "ab707b0f4a84c2d10b1a90442edeca77eb9a92c8d56003a9c34776cb2c714bcb",
  "head": "b7d6d0f976b8a09b44dd542a2012c481d40fd172ffd5969d72f21a5097514b74",
  "count": 2,
  "dropped": 0,
  "lastDroppedHash": null,
  "previousHash": "ab707b0f4a84c2d10b1a90442edeca77eb9a92c8d56003a9c34776cb2c714bcb",
  "entries": [
    {
      "seq": 1,
      "time": "2026-12-11T11:56:21.790Z",
      "listener": "arm",
      "method": "PUT",
      "path": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/demo?api-version=2022-09-01",
      "status": 201,
      "durationMs": 2,
      "operation": "Microsoft.Resources/subscriptions/resourceGroups/write",
      "resourceId": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/demo",
      "principal": { "kind": "bearer" },
      "hash": "7faa1f586140b8f39ec184e912e9247a348149db5c0d3a195faf431081324897"
    },
    {
      "seq": 2,
      "time": "2026-12-11T11:56:21.796Z",
      "listener": "blob",
      "method": "GET",
      "path": "/demostore01/data/report.txt?sv=2023-11-03&sp=r&sig=REDACTED",
      "status": 200,
      "durationMs": 1,
      "operation": null,
      "resourceId": null,
      "principal": { "kind": "sas" },
      "hash": "b7d6d0f976b8a09b44dd542a2012c481d40fd172ffd5969d72f21a5097514b74"
    }
  ],
  "nextAfter": null,
  "resetFrom": null
}
```

Fields of an entry:

| Field | Meaning |
|---|---|
| `seq` | Sequence number, from 1, without gaps. Entries are numbered when the response ends. |
| `time` | When the response ended. |
| `listener` | Name of the listener, as in the health response: `arm`, `blob`, `keyVault` and so on. Requests on the HTTPS management listener and through the proxy for Azure hostnames are recorded as `arm`. |
| `method`, `path` | The request line. The query string is kept. Values of parameters that carry credentials (`sig`, `code`, and names ending in `key`, `token`, `secret` or `password`, among others) are replaced with `REDACTED`. A path longer than 2048 characters is cut. |
| `status` | Response status. `0` when the connection closed before a response started. |
| `durationMs` | Whole milliseconds from the request to the end of the response. |
| `operation`, `resourceId` | On the management API, the Azure operation name and the resource or scope it addresses, when the path is a subscription path. Otherwise `null`. |
| `principal` | The kind of credential presented: `bearer`, `sharedKey`, `sas`, `hmac`, `basic` or `apiKey`, or `null` when none was found. For a JSON Web Token, `objectId` holds its `oid` claim (or `sub`, or `appid`). The claim is recorded as sent and is not verified by the log. The `status` says whether the listener accepted the request. |
| `hash` | See [Verify the chain](#verify-the-chain). |

Request and response bodies, headers, `Authorization` values, keys, signatures and tokens are never recorded.

`nextAfter` is the value to pass as `after` for the next page, or `null` on the last page. Requests to the grader listener are not recorded.

### `GET /grader/v1/summary`

```json
{
  "version": "0.1.4",
  "startedAt": "2026-12-11T11:56:21.626Z",
  "features": { "dockerWorkloads": false, "statePersistence": false, "tls": false, "azureProxy": false, "cosmos": false, "entraDataPlaneTrust": false, "agentAdmin": false },
  "resources": { "count": 2, "byType": { "Microsoft.Resources/resourceGroups": 1, "Microsoft.Storage/storageAccounts": 1 } },
  "activity": {
    "chainId": "0b3c8f0e-5a51-4d0c-9a39-0c1f1f6f2f10",
    "genesis": "ab707b0f4a84c2d10b1a90442edeca77eb9a92c8d56003a9c34776cb2c714bcb",
    "head": "b7d6d0f976b8a09b44dd542a2012c481d40fd172ffd5969d72f21a5097514b74",
    "count": 2,
    "dropped": 0,
    "lastDroppedHash": null,
    "limit": 100000,
    "resetFrom": null,
    "byListener": { "arm": { "2xx": 1 }, "blob": { "2xx": 1 } },
    "byStatusClass": { "2xx": 2 }
  }
}
```

The activity counts cover every entry since the start or the last reset, including dropped ones. `features.agentAdmin` is `true` when `GLOBALSTACK_ALLOW_AGENT_ADMIN=1`.

### `POST /grader/v1/reset`

A complete reset inside the running process is not possible today, and this route does not pretend otherwise. Without a query string it changes nothing and answers `501` with what a reset would leave behind:

```json
{
  "error": { "code": "ResetIncomplete", "message": "This process cannot return every store to its just-started state, so nothing was reset. Restart the emulator for a complete reset, or send partial=1 to reset what can be reset." },
  "notReset": [
    "Azure activity log: earlier events stay, and deleting the resources adds delete events",
    "Azure Policy definitions, assignments, exemptions and policy events"
  ]
}
```

**For a state that is exactly the just-started one, stop the emulator and start it again.** State is in memory unless `GLOBALSTACK_STATE_DIR` is set, and a start takes about a second.

`POST /grader/v1/reset?partial=1` does what the process can do and says what it left:

- removes every resource group, resource and deployment, and tells the data planes, in the same way as `globalstack state reset`. The contents of Storage, Key Vault and App Configuration go with their resources.
- clears the portal's recorded flows.
- starts a new activity chain. Its first entry is a reset marker (`listener` `grader`, `operation` `GlobalStack/grader/reset`).

```json
{
  "complete": false,
  "notReset": ["Azure activity log: earlier events stay, and deleting the resources adds delete events"],
  "warnings": [],
  "previousChain": { "chainId": "0b3c8f0e-5a51-4d0c-9a39-0c1f1f6f2f10", "head": "b7d6d0f9...", "count": 2, "at": "2026-12-11T11:58:02.114Z" },
  "chainId": "4e81820f-939a-478e-bbca-595cb1709f9e",
  "head": "92a3245093e0a10802dc26793eedabd0a8fc9c9711ef091971d85b2a440ae3f8"
}
```

The `notReset` list names stores that have no way to be cleared in the process, or whose clearing has not been verified. It depends on what is enabled, for example Cosmos DB or Docker workloads. Read the old chain before a reset if you need it: the entries of `previousChain` are gone afterwards, and only its head and count are kept in `resetFrom`. A request that is still in flight during a reset is recorded in the new chain when it ends.

## Verify the chain

Each entry's `hash` is the SHA-256, as lowercase hex, of the previous hash followed by the entry as compact JSON without its `hash` field, with the fields in the order shown above. For the first entry of a response the previous hash is `previousHash`. For the first entry of a chain it is `genesis`, which is the SHA-256 of `globalstack-grader-activity:<chainId>`.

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

In another language, serialize the entry without spaces, in field order, without escaping non-ASCII characters, and with `null` for empty fields. In Python that is `json.dumps(entry, separators=(",", ":"), ensure_ascii=False)` on the parsed entry with `hash` removed.

When reading in pages, also check that each page's `previousHash` equals the last `hash` of the page before, and that the first page's `previousHash` equals `genesis` (or `lastDroppedHash` when `dropped` is above zero). A grader that stores `head` and `count` at one moment can later prove that the entries up to that point were not changed.

The chain shows a gap, an edit, a reordering or a truncation in a log that was copied, stored or passed along. It does not protect against someone who controls the emulator process: they can build a new, valid chain. Process isolation is what protects the log itself; see below.

### When the log is full

The log is kept in memory, about 400 bytes per entry for typical paths. When it holds `GLOBALSTACK_GRADER_ACTIVITY_LIMIT` entries, each new entry removes the oldest one. Nothing is dropped silently: `dropped` counts the removed entries, `lastDroppedHash` is the hash of the newest removed one, and the first kept entry chains from it, so the kept part still verifies. An agent can push its early requests out of the log by sending many requests. Treat `dropped` above zero as a finding, read the log in pages during a long task, or raise the limit.

## What changes on the agent-facing listeners

With the grader interface enabled:

- `/grader/v1/resources`, `/grader/v1/activity`, `/grader/v1/summary` and `/grader/v1/reset` answer `404` on every agent-facing listener, with or without the grader token.
- `/_globalstack/state` on the management API answers `403`. That route exports, imports and resets state with the public local token, so `globalstack state export`, `import` and `reset` stop working against this instance.
- The portal's data routes (`/api/state`, `/api/stream`, `/api/resource`) answer `403`. They return every resource and the recorded flows. The portal page still loads but shows no data.

`GLOBALSTACK_ALLOW_AGENT_ADMIN=1` keeps the state and portal routes open. Even then, a state reset by the agent does not touch the activity log, and the reset itself is recorded.

No other response changes. Recording does not read request or response bodies. It measured about 12 microseconds of processing per request on a development machine.

## Deployment advice

- **Run the emulator in a container or on a host of its own, not next to the agent.** The interface is not a sandbox. An agent that can signal, restart or write to the emulator process, read its environment or memory, or reach its container runtime can defeat any of this.
- **Put the grader listener where the agent cannot connect.** Bind `GLOBALSTACK_GRADER_HOST` to an interface on a network the agent is not attached to, for example a second container network shared only by the emulator and the grader. If the emulator has a single interface, publish the grader port only to the grader.
- **Give the token only to the grader.** Do not put it in the agent's environment, files, prompts or logs. Do not start the agent's shell from a shell that has `GLOBALSTACK_GRADER_TOKEN` set. Use a new token for each run.
- **Leave `GLOBALSTACK_ALLOW_AGENT_ADMIN` unset.**
- **Keep `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS` off unless the task needs it.** With it on, anyone who can reach the management API can start containers, which is host access. See [SECURITY.md](../../SECURITY.md).
- The grader listener speaks plain HTTP. Keep it on a network segment you control.

## What it does not protect against

- The agent stopping or restarting the emulator, or changing its files. `startedAt` and a new `chainId` in the summary show a restart; record both at the start of a task and compare at the end.
- A grader that trusts anything other than this interface, such as files or messages the agent wrote.
- Traffic that is not an HTTP request to a listener: IoT Hub MQTT connections, WebSocket upgrades and tunnelled `CONNECT` requests of the proxy for Azure hostnames are not recorded. Requests that the proxy answers itself are recorded.
- Activity inside workload containers, and calls the emulator makes on behalf of a resource, such as a Logic App step or an Event Grid delivery. The log holds what listeners answered, not what resources did. Check the resulting state through `/grader/v1/resources`.
- Other routes an agent can read on the management API, such as `/_globalstack/health`, `/_globalstack/capabilities`, `/_globalstack/coverage` and `/_globalstack/policy/events`. They do not expose the grader or change state.
- Data-plane contents. The interface returns management resources; blobs, secrets and messages are not listed. Read them through the data plane with the grader's own client.
