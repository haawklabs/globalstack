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
- **No agent access to administration.** With the grader on, the state route on the management API and the portal's data routes answer `403` unless `GLOBALSTACK_ALLOW_AGENT_ADMIN` is set. No agent-facing listener has a fault route, and the state route is the only one that can reset.
- **A record the agent cannot edit.** Every HTTP request that reaches the handler of an agent-facing listener is appended to a hash chain that only the grader listener serves. See [Verify the chain](grader-interface.md#verify-the-chain). A request is two entries: its arrival, written before anything acts on it, and its completion, written when the answer is finished or the connection closes. A request still being answered is in the log as an arrival without a completion, and may already have changed state. `inFlight` in the grader summary counts the requests still being answered. A seal gives them a limited time and records what it cut off.
- **An end the agent cannot move.** `POST /grader/v1/seal` turns away every later HTTP request, gives the open ones a limited time, and keeps a copy of the resource list and the log as they were at one instant. A handler that goes on after that can change the live state and not the copy, and the last entry of the chain carries the hash of the copied resource list. MQTT, AMQP, WebSocket and `CONNECT` traffic is not turned away, and data-plane contents other than Key Vault keys and current secret values are not frozen. The copy is in the memory of the emulator, so a crash loses it, and nothing yet limits how much an agent can store: a very large state can make the seal fail or exhaust the memory of the process. Treat a failed seal as an infrastructure failure. The scorer of the Inspect integration seals first and grades only the copy: the resources and the log of one instant. See [Sealing a run](grader-interface.md#sealing-a-run).
- **A failed request handler does not end the run.** An error thrown while one HTTP request is handled ends that request, with a `500` when its answer had not started, and is counted in the summary and marked in the log. A failure after the answer was finished is a marker of its own. An agent that finds such a request can no longer stop the emulator with it. This does not cover errors in timers, event listeners and background work, which still end the process, nor IoT Hub MQTT, AMQP over TLS and the Docker-backed gateways, nor a request that exhausts the memory of the process or keeps it busy in a way the limits below do not cover. The failed handler may have stored a part of its write. The run is scored as usual and is never `invalid` for this; the count is in the summary, and the scorer of the Inspect integration does not report it yet. The exception: a stored value that the grader cannot serialise, such as a Key Vault secret with tags nested 8,000 deep, makes the resource list, a snapshot and the seal fail, and the run ends as an infrastructure failure. The request shape limit, a separate change, refuses that input. See [When a request handler fails](grader-interface.md#when-a-request-handler-fails).
- **Limits on template evaluation.** A deployment template cannot exhaust the memory of the process with the string, array, format and padding expressions that did so before, or keep it evaluating without end: the size of each value, the size of the expanded template, the intermediate data and the steps are limited, for nested deployments and copy loops together. With the grader interface enabled, all nested templates of a request also share one count of 800 resources, one size of 4 MiB and 250,000 values. That is stricter than Azure, which gives each template its own 800 resources and 4 MB: without the shared count 2,400 nested resources kept the grader waiting for about 15 seconds. The refusal is a normal `400` in the log. A template within the limits still occupies the process while it runs, and the grader waits as long. In a process with a 256 MiB heap on a busy machine, the slowest accepted template found took 15 seconds and an ordinary one of 800 resources up to 9, so give grader requests a longer timeout than that. The limits cover template expressions only, not the parsing of a large request body, and each Azure Policy expression has them by itself. See [Deployment template limits](../configuration.md#deployment-template-limits).
- **Faults the agent is not told about and cannot switch off.** See [Fault injection](fault-injection.md).
- **An outbound policy.** `GLOBALSTACK_OUTBOUND=deny` stops calls that deployed resources would make. See [Network behaviour](../security/network-behaviour.md).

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

- **Identity.** The principal in an activity entry is what the request claimed. Local tokens are public values. Do not score on who made a request unless the task issued that identity itself.
- **Traffic it does not record.** IoT Hub MQTT connections, AMQP connections, WebSocket upgrades, tunnelled `CONNECT` requests, requests the HTTP parser refuses before a handler runs (a malformed request, headers that are too large) and calls the emulator makes on behalf of a resource are not in the activity log.
- **What a request cut short did.** A client that closes its connection before the answer is recorded with status `0`. The request may still have changed state. Score on the state the grader reads, not on the absence of a success status.
- **Its own availability.** The emulator is one process. A request that makes it slow or stops it also stops the grader listener, and the activity log is held in memory. Read the log during the run, not only at the end.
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

To tell these apart, record `startedAt` and `chainId` from the grader summary at the start of a task and compare them with the receipt of the [seal](grader-interface.md#sealing-a-run) at the end, and check `dropped` in the activity response and `refused` in the summary. By default a full log refuses requests it has no room for and drops nothing, so a flood removes nothing from the record, and over direct HTTP the run is scored as any other. When the scorer calls the grader through the emulator container, a page of the log or a single resource larger than the 10 MiB of output Inspect keeps from a call makes the read fail, and the run is an infrastructure failure. This is a known limit until pages of the log are limited by bytes.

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
