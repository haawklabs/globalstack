# Production scenarios

Five applications exercise deployment, requests, faults and recovery. Each scenario deploys
a compiled ARM template that references application images, then calls the running workloads.
Endpoints, credentials and names come from configuration.

All data is synthetic. Assertions for every scenario are registered in
[`requirements.json`](requirements.json).

## Scenarios

### Scenario 1: document processing and search

An authenticated client uploads documents to an ingress app. Blob Storage events reach a Durable
Functions orchestration through Event Grid. Containerized ClamAV and YARA workers scan each blob
version, text is extracted (TXT, text PDF, DOCX, OCR for scanned PDF), and PostgreSQL records the
revision and an outbox event in one transaction. An outbox drain publishes clean documents to
Azure AI Search, where queries enforce tenant and access filters. Failures reach a Service Bus
queue with explicit dead-lettering and replay.

Components: [`document-app/`](document-app/README.md), [`document-infra/`](document-infra/README.md),
[`fixtures/`](fixtures/). Local runner: `document-combined-local.mjs`.

### Scenario 2: financial research and RAG

Analysts ask questions over synthetic regulatory filings through API Management. Filings are
parsed, embedded and indexed for hybrid vector and keyword search. Separate research,
calculation and synthesis steps produce cited answers with decimal arithmetic. Content Safety and
Prompt Shields screen input, retrieved text and output, and Cosmos DB keeps a tenant-partitioned
audit record of every answer.

Components: [`financial-app/`](financial-app/README.md), `financial-infra/`. Local runner:
`financial-local.mjs`.

### Scenario 3: support operations agent

Support tickets arrive on Service Bus sessions keyed by customer. A Durable Task Scheduler
orchestration moves each ticket through triage, investigation, approval and reply. The agent calls
an MCP tool server hosted in Functions, using its own managed identity, against customer and order
data in Azure SQL with Entra-only authentication. Refunds above a threshold wait for a human
approver through an on-behalf-of token exchange and execute exactly once. Conversation memory lives
in Cosmos DB with hybrid search per customer.

Components: `support-agent-app/`, `support-agent-infra/`. Local runner: `support-agent-local.mjs`.

### Scenario 4: enterprise AI gateway

Three teams call one API Management gateway that exposes model inference routes. The gateway
authenticates to the model account with managed identity, applies per-team token limits, quotas,
model allowlists and token metrics, serves repeats from a semantic cache, routes through a
primary-plus-spillover backend pool with a circuit breaker, screens content, and exposes an
internal REST API to agents as an MCP server.

Components: [`ai-gateway-app/`](ai-gateway-app/README.md), `ai-gateway-infra/`. Local runner:
`ai-gateway-local.mjs`.

### Scenario 5: customer insights

Synthetic call transcripts land in Blob Storage. An Event Grid triggered processor redacts PII with
the Language service, classifies each transcript with strict structured output, and stores results
and embeddings in PostgreSQL with pgvector under a token budget ledger. An analytics copilot turns
questions into a single parsed `SELECT`, scoped to the caller's region by app role.

Components: `insights-app/`, `insights-infra/`. Local runner: `insights-local.mjs`.

## Running locally

Requirements:

- Install the [checkout dependencies](../../docs/getting-started.md#install) and use a disposable Linux host with a local Docker engine.
- Follow the [workload networking instructions](../../docs/security/network-behaviour.md#linux-host-input-policy-for-docker-workloads).
  Install the current nftables policy and make it readable by the verifier. Run the suite in the
  reserved `globalstack` cgroup so Functions and Container Apps can receive platform callbacks.
  When upgrading, replace the old rules and recreate old workload networks.
  The gate sets `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` for its child processes.
- The support scenario requires the SQL Server container image. Only after accepting its
  licence terms, set `GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y` in the runner environment.
  The gate checks acceptance before starting a selection that includes support.
- Keep at least 40 GiB free before each scenario, and 41 GiB before `document-core`,
  `document-faults` and the image builds of a selection that has either.
- Application dependencies, installed once:

  ```sh
  for app in document-app financial-app insights-app support-agent-app; do
    (cd experiments/production-scenarios/$app && npm ci --ignore-scripts)
  done
  ```

To run a scenario without the gate, set `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` and point
`GLOBALSTACK_LOCAL_MODELS_URL` at a compatible model server.

## Local Portal regression

On GitHub Actions, dispatch **Scenario regression** with `portal_only` selected. This runs
the browser checks separately from the seven application profiles. It needs no SQL Server
and uploads only the regression report. Screenshots, video and private logs stay on the
disposable runner. Leave `portal_only` off to run the application baseline.

Run `npm run e2e:scenarios -- --portal-only --out=<fresh-directory>` from the repository root.
This focused gate requires the gateway and insights Portal checks, their recording checks and
both cleanups. A missing or blocked check fails the gate. It leaves the application baseline
unchanged. The ordinary gate can run without a browser.

Install `playwright-core` and its matching Chromium and video encoder. Set `PLAYWRIGHT_CORE`
to the absolute path of its `index.mjs` if installed outside the workspace. Set `CHROMIUM`
to use a specific executable. The replay also needs `ffmpeg` with VP8 encoding on PATH
or an absolute executable path in `FFMPEG`.

Each scenario records the local Portal from the first observation of the deployed app through
a revision change and resource group deletion. The runner checks the app by ARM ID and
confirms the deleted group returns HTTP 404. The `media` directory holds three screenshots,
the live WebM, a three-second replay cut around those observations and a manifest mapping
each replay segment to the original. The recording entry in `results.json` pins the manifest
SHA-256. Keep that digest separately to verify a copy later with `verifyMedia(dir, digest)`
from `portal-evidence.mjs`. Keep raw output private. This gate never opens Microsoft Azure
Portal and does not measure agreement with a live Azure deployment.

## Regression gate

From the repository root, `npm run e2e:scenarios` runs seven profiles across five applications.
Document processing has separate `core`, `faults` and `recovery` profiles because its fault probes
depend on each other. The gate requires previously passing checks in the
[committed baseline](regression/baseline.json). It reports results outside the baseline separately.

### Host prerequisites for document processing

The `document-*` profiles need a local Linux Docker host prepared with the
[workload input policy](../../docs/security/network-behaviour.md#linux-host-input-policy-for-docker-workloads),
and the run must start inside `/sys/fs/cgroup/globalstack`. Only the mode `trusted`, which is for
trusted applications on a disposable host, does without both. The `core` and `faults` profiles also
need `java` and `javac` from JDK 17 or later on PATH and the queue broker image:

```sh
broker=$(node --input-type=module -e "import { durableServiceBusImage } from './experiments/production-scenarios/service-bus-durable-native-backend.mjs'; console.log(durableServiceBusImage)")
docker pull "$broker"
```

The gate needs 40 GiB of free disk, and 41 GiB for `core` and `faults`. It checks Docker,
the host, Java, the broker image and the disk before it starts a scenario. When one is not ready it writes a code and the reason under `preflightFailure`
in `regression-report.json` and exits with an error. A later failure names its stage and, where
known, a code. Raw errors stay in `runner.log` and in `failures.private`, one file per failure, in the output directory.
Do not share those files. The
[launch example](../../docs/security/network-behaviour.md#run-the-document-scenario) shows how to
start `document-faults`.

The gate fails when:

- a check listed in the baseline fails, is blocked or does not run,
- a runner crashes or times out,
- a runner explicitly reports cleanup failure, or
- the gate detects leftover workload containers, even if the runner reports success.

If the gate finds leftover containers, it stops before the next scenario.

Model calls go to a deterministic stub ([`regression/model-stub.mjs`](regression/model-stub.mjs))
instead of a real model, so results are repeatable and a run finishes without a GPU. The stub
returns lexical embeddings, rule-based safety verdicts, tool calls chosen by word overlap and
schema-conformant structured output. Checks that depend on real model quality are therefore not
in the baseline; they are measured separately with a real model.

Options:

| Option | Effect |
| --- | --- |
| `--only=ai-gateway,insights` | Run only the named scenarios (`document-core`, `document-faults`, `document-recovery`, `financial`, `support-agent`, `ai-gateway`, `insights`). |
| `--out=<dir>` | Keep run output, logs and `regression-report.json` in this directory. |
| `--timeout-minutes=<n>` | Per-scenario timeout (default 60). |
| `--update-baseline` | Add newly passing checks to the baseline. It refuses to drop a check that passed before. |
| `--allow-drops` | With `--update-baseline`, also drop checks that no longer pass. Use only with a reviewed reason. |

When a change makes more checks pass, update the baseline in the same pull request so the
improvement is locked in. A baseline that loses checks needs a written justification in the pull
request.

The gate's own logic is covered by `npm run test:scenarios`.

### Customer insights token accounting

Use a fresh scenario database and rebuild the processor and copilot images together
after changing the token ledger schema. The ledger key includes both the UTC window
start and the window duration. A five-minute test budget and a ten-minute workload
budget can start at the same instant. The processor settles each reservation against
the original pair, even if another configuration has started processing work.
The older schema did not record durations. The scenario bootstrap does not migrate
a populated ledger from that schema.
