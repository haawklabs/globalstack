# Threat model for agent evaluation

This page says who is trusted when an AI agent is evaluated against GlobalStack, what the emulator enforces, what the deployment around it must enforce, and what a result means. It applies when the [grader interface](grader-interface.md) is on. For everyday local development, the threat model in [SECURITY.md](../../SECURITY.md) applies instead.

## The assumption

The agent under test is treated as adversarial. It may try to reach the grader, read hidden task material, change the record of what it did, make the emulator unavailable, or reach the network outside the task. This holds for a policy being trained as well: a trusted training harness still sends actions chosen by an untrusted model.

## Who is trusted

| Component | Trusted | Why |
|---|---|---|
| The agent, its tools and its container | No | It is what is being measured. |
| Anything the agent wrote: files, messages, resource names, tags, request headers | No | It is agent-controlled data, even when it appears in the activity log. |
| The emulator process | Yes, with limits | It implements the cloud and records the activity. See [What the emulator cannot vouch for](#what-the-emulator-cannot-vouch-for). |
| The grader and the scorer | Yes | They hold the grader token and decide the result. |
| The runner that starts containers and networks | Yes | It enforces the separation below. |
| Hidden task material: fault plans, seeds, reference solutions, scorer code | Yes, and secret from the agent | The agent may learn of a fault only by meeting it. |

## What the emulator enforces

- **A separate grader listener with a secret.** It needs the token in `GLOBALSTACK_GRADER_TOKEN`, compared in constant time. Agent-facing listeners answer `404` for grader routes.
- **No agent access to administration.** With the grader on, the state, check, calls and policy report routes on the management API and the portal's data routes answer `403` unless `GLOBALSTACK_ALLOW_AGENT_ADMIN` is set. The routes of `globalstack snapshot` and `globalstack preflight` answer `403` either way. No agent-facing listener has a fault route, and the state route is the only one that can reset. Do not give the agent [`globalstack mcp`](../mcp.md#role-checks-and-evaluations) with an administrator or grader token.
- **A record no agent-facing route can edit.** It is in the memory of the emulator and is lost when the process dies. Every HTTP request that reaches the handler of an agent-facing listener is appended to a hash chain that only the grader listener serves. See [Verify the chain](grader-interface.md#verify-the-chain). A request is two entries: its arrival, written before anything acts on it, and its completion, written when the answer is finished or the connection closes. A request still being answered is in the log as an arrival without a completion, and may already have changed state. `inFlight` in the grader summary counts the requests still being answered. A seal gives them a limited time and records what it cut off.
- **An end the agent cannot move.** `POST /grader/v1/seal` turns away every later HTTP request, gives the open ones a limited time, and keeps a copy of the resource list and the log as they were at one instant. A handler that goes on after that can change the live state and not the copy, and the last entry of the chain carries the hash of the copied resource list. MQTT, AMQP, WebSocket and `CONNECT` traffic is not turned away, and data-plane contents other than Key Vault keys and current secret values are not frozen. The copy is in the memory of the emulator, so a crash loses it. The records of the management API have a [limit](#limits-on-stored-records), and other stores have none yet: a very large state there can make the seal fail or exhaust the memory of the process. Treat a failed seal as an infrastructure failure. The scorer of the Inspect integration seals first and grades only the copy: the resources and the log of one instant. A restore for a [replay](grader-interface.md#keep-the-agent-out-during-a-replay) keeps turning away HTTP requests that do not carry its key, so a process the agent left running cannot write into the state a saved file is judged on. See [Sealing a run](grader-interface.md#sealing-a-run).
- **A failed request handler does not end the run.** An error thrown while one HTTP request is handled ends that request, with a `500` when its answer had not started, and is counted in the summary and marked in the log. A failure after the answer was finished is a marker of its own. An agent that finds such a request can no longer stop the emulator with it. This does not cover errors in timers, event listeners and background work, which still end the process, nor IoT Hub MQTT, AMQP over TLS and the Docker-backed gateways, nor a request that exhausts the memory of the process or keeps it busy in a way the limits below do not cover. The failed handler may have stored a part of its write. The run is scored as usual and is never `invalid` for this; the count is in the summary, and the scorer of the Inspect integration does not report it yet. The exception: a stored value that the grader cannot serialise, such as a Key Vault secret with tags nested 8,000 deep, makes the resource list, a snapshot and the seal fail, and the run ends as an infrastructure failure. The request shape limit, a separate change, refuses that input. See [When a request handler fails](grader-interface.md#when-a-request-handler-fails).
- **Limits on template evaluation.** The size of each value, the size of the expanded template, the intermediate data and the steps of a deployment template are limited, for nested deployments and copy loops together. The templates that ended a process with a 256 MiB heap or kept it busy for more than 40 seconds in our tests (strings and arrays that double, long padding, objects with integer names, long names of resources that are not deployed, loops over a large text or object) are refused, and the grader answers afterwards. Other templates may still do so. With the grader interface enabled, all nested templates of a request also share one count of 800 resources, one size of 4 MiB and 250,000 values. That is stricter than Azure, which gives each template its own 800 resources and its own size: without the shared count 2,400 nested resources kept the grader waiting for about 15 seconds. The refusal is a normal `400` in the log. A template within the limits still occupies the process while it runs, and the grader waits as long. In a process with a 256 MiB heap on a busy machine, the slowest accepted template tried took 8 seconds, one of 800 resources up to 7, one of 800 resources under 25 policies up to 17, and the slowest request found with policies and the deployments they start 25, so give grader requests a longer timeout than that. The policies of a request share limits of their own, and a policy that passes one refuses the write with `GlobalStackPolicyEvaluationLimit`, not as a policy denial. The deployments that policies start share another set; one that does not fit fails, normally before it writes anything, and is recorded in the policy events. The limits do not cover the parsing of a large request body. See [Deployment template limits](../configuration.md#deployment-template-limits).
- **Faults that no agent-facing route shows or switches off.** See [Fault injection](fault-injection.md).
- **An evaluation profile.** With `GLOBALSTACK_EVALUATION_PROFILE` set, listeners, resource types and actions that the workload does not need are refused before they are evaluated. Failures reachable through what the profile serves remain. See [Evaluation profiles](evaluation-profiles.md).
- **Roles, when asked to.** With `GLOBALSTACK_ROLE_CHECKS=true` a caller of the management API has only the roles it was given, and no public value makes it the administrator. Without it, every caller is the owner. [Role checks](role-checks.md) lists what is checked, what is closed and what is not covered.
- **Trusted storage reads.** For the [private storage task](grader-interface.md#storage-reads-of-a-prepared-run) the seal reads a blob over a copy of the state, with a signing key that only that copy trusts. The key, the tokens and the origin of each read stay in the process, and no request of an agent can set them. The public read uses one modeled public address. The repair contract also requires public access to be disabled.
- **An outbound policy.** `GLOBALSTACK_OUTBOUND=deny` stops calls that deployed resources would make. See [Network behaviour](../security/network-behaviour.md).

## Request limits

These limits are fixed and apply with or without the grader. Each refusal is a normal answer, recorded in the activity log, and nothing from the body is stored.

| Limit | Value | Answer past it |
|---|---|---|
| Nesting of a JSON request body | 128 levels | `400` |
| Objects, arrays and strings in a JSON request body, without the property names | 250,000 | `400` |
| Property names in a JSON request body | 250,000 | `400` |
| Numbers, `true`, `false` and `null` in a JSON request body | 250,000 | `400` |
| The same where a body may carry vectors: every AI Search route, Cosmos DB documents and queries, the Azure OpenAI, Content Safety and other routes of the Azure AI services listener except Language, and API Management gateway requests whose body a policy or backend entity reads | 2,000,000 | `400` |
| Memory that objects with integer property names take when copied | 16 MiB | `400` |
| Fields in a form body on the management API | 1,000 | `400` |
| Application Insights telemetry and query bodies after gzip is expanded | 16 MiB | `413 PayloadTooLarge` |
| Tags of a resource group or resource, as in Azure: pairs, characters in a name (on a storage account), characters in a value | 50, 512 (128), 256 | `400 TooManyTags`, `InvalidTagNameLength`, `InvalidTagValueLength` |
| `staticwebapp.config.json` in a Static Web Apps deployment | 1 MiB | `400 InvalidConfiguration` |
| RSA key size in Key Vault, also for keys made through the management API or a template | 2048, 3072 or 4096 bits | `400 BadParameter` |

The error code is the one the service gives for a malformed body, such as `InvalidRequestContent` on the management API and `BadParameter` in Key Vault, or `RequestContentTooComplex` where it has none. A deployment template of 800 network security groups with 12 rules each stays under half of each limit. One AI Search upload of 1,000 documents with vectors of 1,536 dimensions, about 1.5 million numbers, is accepted. The size limits of a listener apply as well: 1 MiB for the Azure AI services and 64 KB for Cosmos DB items kept in PostgreSQL, so those bodies reach the size limit first.

Integer property names have a limit of their own because Node sets aside an array up to the largest such name when it copies the object: `{"1020":0}` takes 12 KB. A body may hold about 1,350 objects like that one, 116,000 objects whose one name is an integer of 1024 or more, or an API description of 2,000 operations with the responses 200, 400, 404 and 500.

**Accepted bodies can still stall or stop the process.** The worst accepted body found takes 59 MiB once parsed and another 90 MiB for each copy the emulator makes. Alone, the accepted bodies tried on the resource group, storage account, AI Search, table and App Configuration routes were stored, listed, saved in a snapshot, restored and sealed within a 256 MiB heap. Two accepted bodies were not: a template deployment of 3.5 MB whose one resource holds very many small objects ended the process, and after a Key Vault secret of 7.4 MB was stored, a restore of its snapshot did. One accepted body can also occupy the process, the grader listener included, for a long time: on a loaded development machine an AI Search index definition of 10.7 MB took about 10 seconds, and a resource group of 7.4 MB about 33 seconds to store and 24 to list. Two such Search bodies at once, or four such management API bodies, exhausted a 256 MiB heap before the bytes held at once were [limited](#limits-on-bodies-and-connections). What the management API stores is [limited](#limits-on-stored-records) as well.

These limits do not cover:

- responses that Logic Apps `Http` actions and the API Management gateway fetch from a backend,
- `parse_json` in log queries,
- API Management policy XML and other XML bodies,
- YAML,
- the expansion of zip packages, except the size of `staticwebapp.config.json`,
- the size of a body on a listener that has no size limit, while the grader interface is off,
- the blobs that Data Factory copies store: each copy has a limit, their number and total size do not,
- a short template that expands to a large result.

Treat a stop from any of these as an [infrastructure failure](#what-a-result-means).

### Limits on bodies and connections

These are not Azure limits. They apply only while the grader interface is enabled, to all agent-facing HTTP listeners together, HTTPS and the proxy for Azure hostnames included. The grader listener is not counted and not limited by them.

| Limit | Value | Past it |
|---|---|---|
| One request body | 16 MiB, or `GLOBALSTACK_MAX_INFLIGHT_BYTES` | `413 RequestBodyTooLarge` |
| Request bodies held at once, from their first byte until the handler is done with them | The same value | `503 ServerBusy` with `Retry-After: 10` |
| Requests accepted and not yet answered in full | 128 | `503 ServerBusy` with `Retry-After: 10` |
| Answers written and not yet taken by their clients, when the next request starts | 16 MiB | `503 ServerBusy` with `Retry-After: 10` |
| Time for a request body to arrive | 30 seconds | `408 RequestTimeout` |
| Open connections | 256 | The connection that has waited longest without a request is closed, or the new one when all have a request |
| Time for a connection to send the headers of a request, TLS and `CONNECT` included | 10 seconds | Closed |
| Time to read an answer, or to finish sending a refused body | 30 seconds, 10 seconds | Closed |
| Requests sent ahead of their answers on one connection | 16 | Closed |

A handler starts when the whole body has arrived, so a refused request has changed nothing. One handler starts in each turn of the event loop, so the grader is served between them. An answer is never cut to fit: one list of everything stored is sent whole. The refusal is written at once, after the answers to earlier requests on its connection, and the rest of the body is read and thrown away, so a client that reads only after it has sent everything still gets it. It is an ordinary completion in the activity log, whose [`limit`](grader-interface.md#get-graderv1activity) names the reason, and the summary counts it by status. A closed connection that had no request leaves no entry and is not counted. Requests sent behind a refused one on the same connection are not carried out and not recorded.

The emulator cannot tell clients apart. During a flood an honest request can get `503`, or lose its connection before it is answered. A client without a flood can meet the limit too: of eight uploads of 8 MiB at once, six got `503`. What a body that has not arrived in full holds is given back after 30 seconds at the latest, unless the agent sends new ones. A body whose handler works stays counted, however long that takes, and so do connections without a time limit. Requests without a body are served while only the bytes are used up. `/_globalstack/health` is refused like any other request.

A blob, a file or a container layer larger than the limit has to be uploaded in blocks or chunks, or the setting raised together with the memory of the container. Without the grader interface nothing here applies.

In a 512 MiB memory scope without swap and with a 256 MiB heap, under the `private-storage` profile, the process survived each of these floods and the run could be sealed: 70 open bodies of 8 MiB (peak 129 MiB), 22,000 connections with unfinished headers (64 MiB), 240 half-open requests (52 MiB), 2,000 HTTPS connections and 1,500 proxied ones with unfinished bodies (126 and 128 MiB), four deployments, each with a body close to the request shape limits (281 MiB), 18 million chunks of one byte (69 MiB), and a mixture of all kinds (114 MiB). While the bodies or requests were used up, honest writes got `503` for up to 28 seconds.

Not limited: WebSocket connections and tunnels the proxy passes through count as connections but may stay open; IoT Hub MQTT, AMQP and the Docker-backed gateways are outside; a body of very many tiny chunks can keep the process busy for seconds; answers of handlers that wait for something else can add up past 16 MiB.

### Limits on stored records

Resource groups, resources, and deployment records with their operations take at most 32 MiB together, or `GLOBALSTACK_STORED_RECORD_BYTES`. This is not an Azure limit and applies only while the grader interface is enabled. A record counts for an estimate of its memory, or for the size of its indented JSON if that is more, so many tiny values count for more than their text. A subnet and the connections of a private endpoint also count for what they add to the lists that their virtual network and their target show. A template of 800 network security groups with 12 rules each fits, also when it is deployed again.

A write that does not fit is answered `413 GlobalStackStorageLimitExceeded`, stores nothing, and has the `limit` `storedRecords` in the activity log. Every delete works when the limit is reached, and so does a write that makes a record smaller, except that some need up to a few hundred bytes free while they are carried out. A deployment needs 8 KiB free to start. If a step does not fit, the deployment stops there and answers `413`; what earlier steps wrote stays, as with any failed deployment. If the record of the deployment does not fit, a short failed one without steps takes its place. Changes the emulator makes itself, such as a provisioning state, and Key Vault secrets and keys set through the vault are counted and not refused.

The resolved step bodies for the grader are not counted. They have a limit of 32 MiB of their own, past which a body is reported as absent and no request is refused. The templates kept for [deployment recovery](deployment-recovery.md) have one of 8 MiB, past which the oldest are dropped.

In the memory scope described above the process survived, and the run could be sealed and read in full, after each of these: 21 storage accounts of 248,000 small objects each (peak 211 MiB), a full store with 120 lists that nobody reads (up to 246 MiB), 960 such lists sent ahead on 60 connections (up to 229 MiB), 120 unread answers to writes of 7 MiB (302 MiB), and a full store, full step bodies, a full log and 60 unread lists together (405 MiB). Honest requests got `503` until those clients lost their connections, about 30 to 45 seconds.

Not limited: management locks, policy objects, soft-deleted vaults, deleted API Management services and everything data planes store.

### Data Factory runs

These follow limits of Azure and apply always:

| Limit | Value | Result past it |
|---|---|---|
| Length of an expression | 8,192 characters | the activity fails with `InvalidTemplate` |
| Response of a web activity, after decompression | 4 MiB | the activity fails with `2001` |
| Result of a Lookup | 4 MiB | the activity fails with `2100` |

These are not Azure limits. They apply only while the grader interface is enabled:

| Limit | Value |
|---|---|
| One value, such as the result of an expression | 16 MiB, 160 levels of nesting |
| Files, tables and written output of one activity, counted together | 96 MiB |
| Inputs and outputs that a run keeps | 32 MiB |
| The same for all runs together | 48 MiB |
| Responses that activities read at the same time | 32 MiB; a file read over HTTP 16 MiB |
| Format of a date | 1,024 characters |
| Work of one activity | 192 Mi units, 24 Mi of them for expressions evaluated at once |
| Work of a run and the runs it starts | 1,024 Mi units |
| JSON that a run reads | the limits on a request body above |
| A delimiter, quote or escape character of a delimited text dataset | 16 characters |

Sizes are estimates of the memory a value takes, not the length of its file. A unit of work is about one byte copied. A run past a limit ends as `Failed`: the activity has the error code `GlobalStackRunLimitExceeded` and a message that names the limit. A run past the limit for the whole run starts nothing more. The request that started the run was answered before, so the activity log and the grader summary show it as an ordinary request. Read the run status to see the failure.

When the history of all runs is full, the oldest finished runs lose data to make room. First their parameters, annotations and the inputs, outputs and user properties of their activities go, and messages are cut to 1,024 characters. If that is not enough, their lists of activity runs go too, and an activity query for such a run returns an empty list. The run itself stays: its ID still answers with its status, times and message. A run that another run waits for keeps its data until that run has read the result. If these and the runs in progress fill the history, the run that needs more fails. With or without the grader interface a factory keeps its last 1,000 runs, and the ID of an older one answers `404`. Azure keeps runs for 45 days.

Without the grader interface none of these apply, and a pipeline can exhaust the memory of the process.

A copy of 17,000 rows with 20 columns is accepted, and so is a Lookup of 5,000 such rows. The heaviest accepted copies measured took about 2 seconds and brought the heap to about 100 MiB with the run history full. A run can last longer: a pipeline that starts itself took 4 to 5 seconds to reach the limit. An Until loop can take about 6,000 iterations.

Other requests wait while an activity computes. Copies and lookups pause on the way, but the expressions of an activity are evaluated without a pause. On a loaded development machine the longest wait of a grader request was 0.5 seconds during the copies and lookups of the tests, and the most expensive expressions tried held the process for 0.8 to 1.1 seconds. Starting many runs at once is not limited: a trigger with 12,000 pipelines made the grader wait 2 to 4.7 seconds.

A value that is repeated in the `hours`, `minutes`, `monthDays` or `weekDays` of a schedule counts once. A value out of range is refused with `400 BadRequest`.

### Firewall rules

Custom rules inspect only the first 128 KB of the bytes of a request body, or what `requestBodyInspectLimitInKB` of an Application Gateway policy says; earlier versions inspected the whole body, and what comes later is now forwarded without inspection. This follows Azure and applies always. A character that the limit splits is left out. `requestBodyInspectLimitInKB: 0` is a convention of GlobalStack, as the smallest value of Azure is 8: rules then see an empty body, which still matches `Any`, `Equal` with an empty value and negated conditions. A value that is not a whole number from 0 to 2,000 counts as 128. Headers, cookies, the query string and the path are not cut.

A policy is refused with `400 InvalidRequestFormat` past these sizes, with or without the grader interface:

| Limit | Value | Source |
|---|---|---|
| Custom rules of a policy | 100 | Azure |
| Match conditions of a rule | 10 in Front Door, 100 in Application Gateway | Azure for Front Door. Azure documents 10 for Application Gateway without enforcing it, and 100 is a limit of GlobalStack |
| Match values of a condition | 10, or 600 with the operator `IPMatch` | Azure |
| Transforms and match variables of a condition | 20 and 100 | GlobalStack |

Azure also documents at most 5 rules with patterns in a Front Door policy and 256 characters in one of its string match values. These are not checked: no figure for the length was found for Application Gateway or for patterns.

Regular expressions run in a matcher whose time grows with the length of the text and not with its possible matches. It gives the same verdict as a JavaScript expression that ignores case. A policy is refused with `400 InvalidRequestFormat`, and a message that names the construct, when a pattern has a syntax error or uses:

- backreferences, lookaround, subroutine references, recursion, conditional patterns, backtracking control verbs, callouts, embedded code, atomic groups or possessive quantifiers,
- inline modifiers other than a leading `(?i)`, comments, branch reset, `(?P<name>)` or `(?'name')` groups, POSIX classes such as `[[:alpha:]]`, or a class that is empty or starts with `]`,
- octal escapes, or a backslash before a letter other than `\d`, `\D`, `\w`, `\W`, `\s`, `\S`, `\b`, `\B`, `\t`, `\n`, `\f`, `\r`, `\xHH`, `\uHHHH` and `\cX`; `\C`, `\R` and `\K` are refused this way,
- more than 2,048 characters, or more than 5,000 states once counted repeats are written out.

Groups such as `(abc)`, `(a|b)` and `(?<name>a)` only group and do not capture. The first list is what Azure documents as unsupported in Front Door, where capturing groups are on it too. The rest are limits of GlobalStack. Azure documents no such list for Application Gateway, so a pattern with lookaround, for example, may work there and is still refused here.

The rules of a policy have a number of steps for one request: 80 million, and 5 million while the grader interface is enabled. A step is one state of a pattern visited or a few characters read, and reading, looking up and transforming the parts of a request take steps too, so the same request gets the same verdict however busy the host is. Five ordinary patterns on a body of 128 KB take about 1 percent of the 5 million, and 100 rules with five such patterns each pass. On a loaded development machine the costliest accepted patterns and searches found used all of it in up to 0.7 seconds of processor time, and in about 1 second on the clock. A limit of 60 seconds stops anything the steps do not count. When the rules need more, the request gets `500` with the code `WebApplicationFirewallEvaluationIncomplete`, in detection mode too. It is not forwarded and does not count as a request that matched no rule. The same answer is given for an unsupported pattern in a policy that was stored without this check, for example by an earlier version.

Rules run in the order of their priority. The first one that matches with an action other than `Log` decides, and later rules are not evaluated. `UrlDecode` decodes every escape that is part of a whole UTF-8 character and leaves the others as they are, also where the inspected part of a body ends.

Known limitations:

- `RequestUri` holds the path without the query string.
- The operator is matched as `Regex` or `RegEx`. A policy that spells it `regex` is accepted and the rule never matches.
- The transform `UrlEncode` is accepted and does nothing.
- A compressed request body is inspected as it was sent and not inflated.

## What the deployment must enforce

The emulator is not a sandbox. These are the runner's job, and a result is only as good as they are:

- The agent runs in its own container, apart from the emulator and apart from the grader.
- The grader listener is on a network the agent is not attached to.
- The agent's network has no route out. Use an internal network, not only the outbound policy.
- The agent cannot signal, restart or write to the emulator process or its files, and has no Docker socket.
- The grader token, fault plans, seeds, reference solutions and scorer code are never in the agent's image, environment, files, prompts or logs. Keep them in files that only the grader mounts.
- The emulator container has CPU, memory and process limits, and the task has a time limit.

[Sandbox profile](sandbox-profile.md) gives container flags that meet these, and [Inspect](inspect.md) has a Compose file that follows them.

## What the emulator cannot vouch for

- **Identity.** The principal in an activity entry is what the request claimed. Local tokens are public values. Do not score on who made a request unless the task issued that identity itself and [role checks](role-checks.md) are on.
- **Traffic it does not record.** IoT Hub MQTT connections, AMQP connections, WebSocket upgrades, tunnelled `CONNECT` requests, requests the HTTP parser refuses before a handler runs (a malformed request, headers that are too large) and calls the emulator makes on behalf of a resource are not in the activity log.
- **What a request cut short did.** A client that closes its connection before the answer is recorded with status `0`. The request may still have changed state. Score on the state the grader reads, not on the absence of a success status.
- **Its own availability.** The emulator is one process. A request that makes it slow or stops it also stops the grader listener, and the activity log is held in memory. Completed refusals are counted, handler failures are recorded, and infrastructure failures are counted in the [report](inspect.md#reporting-a-run). A process death can still lose request-level evidence, so read the log during the run, not only at the end.
- **Its own correctness.** The emulator both runs the task and reports on it. Keep the runner's own observations, such as exit codes, timings and the agent transcript, next to what the grader reports.
- **Fidelity.** A pass means the agent's actions had the scored effect in the emulator. Whether the same actions would have that effect on Azure depends on how closely the operations used follow Azure. [Services](../services/README.md) lists what is covered.
- **Secrecy of public tasks.** A published task with a published seed can be learned. Use private variants where that matters.

## What a result means

Record one of four outcomes for each run, and report them separately:

| Outcome | When |
|---|---|
| Passed | The scorer's conditions hold in the grader's view of state and activity, the chain verifies, and the emulator did not restart. |
| Failed | The run finished, the chain verifies, the emulator did not restart, and the conditions do not hold. |
| Infrastructure failure | The emulator stopped, restarted or stopped answering, a reset or restore reported `complete: false`, or the time limit was hit while the emulator was unresponsive. It is not scored as a task failure. The agent may have caused it, so report how often it happens. |
| Invalid | The chain does not verify, entries were dropped past the log limit, or a separation rule above was not in force. Discard the run. |

To tell these apart, record `startedAt` and `chainId` from the grader summary at the start of a task and compare them with the receipt of the [seal](grader-interface.md#sealing-a-run) at the end, and check `dropped` in the activity response and `refused` in the summary. By default a full log refuses requests it has no room for and drops nothing, so a flood removes nothing from the record, and the run is scored on the requests that were carried out. The size of an answer does not change that through the emulator container either, up to a limit: a page of the log is at most 4 MiB, and a larger resource is read in pieces. The records of the management API have a [limit](#limits-on-stored-records), and data-plane contents have none, so where a profile lets an agent write them it can still exhaust the memory of the emulator, which ends as an infrastructure failure. A page above 256 MiB, which takes a single resource of about that size, is not read through the container, and the run is an infrastructure failure whose reason names the limit. With the default limit on stored records no resource is that large; count runs that reach it with a raised limit in the denominator.

The scorer shipped with the [Inspect](inspect.md) integration seals the run and records the outcome in the score's `outcome` metadata. A seal that fails is an infrastructure failure. A frozen copy that does not match its receipt is invalid. It reports the two outcomes that are not task results with Inspect's `NOANSWER`, which the accuracy metric counts as not correct. A sample whose scorer never ran has no outcome recorded; count it as an infrastructure failure.

When you report a rate:

- **One attempt for each sample.** Decide what will run before it runs, and write it down. Do not retry a sample that raised, and do not continue a stopped run with `eval_retry()` or `eval_set()`: a retry is a second chance that only some samples get. A second run is a run of its own; report both.
- **The denominator is what was scheduled.** The headline rate is passed over all scheduled attempts, taken from that written list and not from the scores that came back. A cancelled sample, a missing log and a scorer that raised are infrastructure failures, not absences.
- **Report the four counts.** Passed over passed plus failed may be given beside the headline, labelled as conditional on the run being scored. It is not a success rate: an agent that breaks the emulator when it is about to fail raises it.
- **Take outcomes from each sample's record.** Over several epochs Inspect's reducers keep one value for a sample and the metadata of its first epoch only.
- **Run the controls.** A reference solution and an agent that does nothing give the rates of infrastructure failure and invalid runs the setup has on its own. A higher rate under an agent is a reason to read those runs; it does not show the agent caused them.

`run_scored()` and `report()` in the Inspect integration [fix the settings, write the list and do the counting](inspect.md#reporting-a-run), and refuse the logs of retries they can recognise. Running the controls and reporting every run remain the operator's to do.

## The four meanings of offline

"Offline" is used for four different things. State which ones a result relies on.

| Meaning | True when |
|---|---|
| The emulator makes no outbound connection | `GLOBALSTACK_OUTBOUND=deny`, no Docker-backed feature is on, and no setting names an outside target such as a database backend or a model endpoint. |
| The agent has no route out | The runner's network gives it none. A hosted model API is a route out for the harness, though not for the agent's tools. |
| Installation needs no network | The image and any provider mirror were fetched before the run. |
| No real cloud is used | Unless a setting or an allowed outbound target names one, or an operator runs a separate live comparison with their own credentials. |
