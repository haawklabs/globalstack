# Local infrastructure training and cloud fidelity

A useful training environment rewards a repair that works again from source, preserves existing data and keeps private resources private. Start with a storage workload. Give two workers the same resource names, a transient failure and different data. A successful submission must work in its own environment and leave the other untouched.

## Operating boundaries

Training, regression and grading run offline. Use the existing Inspect Compose network with no external route, strict proxy mode, outbound denial, an isolated grader and synthetic credentials. Use immutable preloaded images and a local provider mirror. Keep model execution outside the trusted grader. Do not enable host Docker workloads for untrusted submissions. A loopback client constrains one connection. It cannot isolate arbitrary programs. Refuse work when the required sandbox is unavailable.

Cloud validation runs separately, with operator authorization and a disposable scope. It can import reviewed, sanitized evidence into the offline comparison. Never route a missing operation to Azure. A missing observation, an unsupported operation, a model failure and a broken runner need separate results. Reject credentials, raw request bodies and Terraform state in public reports. No production subscription or live capture is part of this plan's first delivery.

## Delivery order

1. **Trust.** Land local transport and offline verdict comparison first. Pin the task revision, scenario seed, artifact SHA-256, evaluator revision, emulator commit and reference provenance in the evaluation archive. Freeze the held-out population before scoring. Reject reused development examples. The first comparator accepts preselected pairs. Independent evidence review and split custody stay with the evaluator.
2. **Reproducibility.** Confirm isolation with two workers. Exercise only state the snapshot supports. Rebuild unsupported state from a fresh instance or reject the task. Add copy-on-write branching after directory, queue, search and database round trips have explicit tests. Abort the affected worker on failed cleanup.
3. **Training.** Generate task variants, then connect the bounded episode API to a trusted controller. Separate agent observations from expected outcomes. Require data preservation and access checks before awarding success. Keep code, tool versions and seeds fixed for repeat trials.
4. **Operations.** Exercise throttling, private access, Terraform convergence and simulated budgets independently. Combine them into the storage repair workload. Follow with a private application, then a messaging pipeline with pending work and rollback. Expand supported faults from observations and label deliberately synthetic cases.
5. **Portability.** Evaluate equivalent outcomes through the same contract. Keep service semantics in provider adapters. Require independent evidence for each provider before claiming compatibility. Add another cloud only after the Azure workload is reproducible.

## First review units

Each item is independently reviewable against main. These are initial slices. The milestones above require an integrated run before release.

### Restrict the training grader transport to loopback

Supply a dedicated Python transport for local training. Accept only a numeric port, ignore environment endpoints and proxies, reject redirects and use an explicit token. Exercise a local listener and a redirect to a second loopback listener. Assert zero requests to the second listener. Reject invalid ports before opening a connection.

Existing remote Inspect clients retain their current transport.

### Measure held-out cloud verdict disagreement offline

Compare independent local and Azure verdicts keyed by task, seed and submitted artifact digest. Count false passes and false rejections separately. Reject duplicates, malformed or empty evidence. Keep unmatched, unsupported and infrastructure errors visible. Undefined rates stay undefined.

Fresh captures and protected holdouts require a separate operator workflow. See #71 and #74.

### Exercise concurrent local emulator isolation

Launch two local emulators with ephemeral ports and distinct grader tokens. Use the same resource ID with different contents in each. Check the other worker rejects the token, verify separate state and reset one worker while preserving the other. Tear down both on error.

This tests state isolation for trusted clients. Arbitrary code still requires separate sandboxes. See #305.

### Require explicit snapshot coverage for training tasks

Add a restore helper that accepts only known supported state categories, checks the restored snapshot identity and rejects reset omissions. Demonstrate a storage restore, reject directory and telemetry requirements before mutation and reject incomplete results.

Extend coverage only after round trips through the backing store. See #126, #127 and #130.

### Generate seeded storage deployment exercises

Generate disjoint training and evaluation names from a seed and split. Pair the public task with a separate grader expectation and reference ARM operations. Check deterministic regeneration, valid names, different splits and that the existing grader rejects a hard-coded solution.

Public seeds are for development. Keep real evaluation seeds and topology families private.

### Bound training episodes and separate grader failures

Add a bounded async Python episode interface driven by trusted reset, action and evaluation callbacks. Make hard safety constraints mandatory. Check terminal success, policy violation, time limit, reset failure and invalid grader output. A runner error must never earn a reward.

No execution of model code in the grader process. Add adapters to training frameworks after the API stabilizes.

The first use of the interface is a one-step episode with four prepared repairs and an optional CPU trainer, see [Train a repair choice on the grader's reward](repair-training.md).

### Rehearse a throttled storage deployment and recovery

Install a seeded fault plan through the grader and run an actual local storage operation. Verify recovery and clear the fault plan. Check the first write receives 429, the retry succeeds and a later write is healthy. Verify cleanup even if the scenario fails.

A synthetic incident exercises recovery and does not measure Azure frequency. See #61 and #140.

### Grade allowed and denied data access together

Grade a trusted pair of read probes against the same protected object with distinct principals. Verify the expected content digest and the exact expected denial. Reject public reads, missing objects, timeouts, wrong content and probes under the same identity. Never emit object data or secrets.

The [private storage task](grader-interface.md#storage-reads-of-a-prepared-run) does this at the seal, with a third read from a modeled public origin. All three reads run inside the emulator. Broader RBAC and identity emulation remain in #104 and #125.

### Grade a second Terraform plan for convergence

Inspect Terraform plan JSON offline after apply. Report remaining changes, replacement, deferred changes and incomplete or errored evidence. Test clean, replacement, output-only changes, unreadable and incomplete plans. Never include values in diagnostics.

Follow with real provider workflows using the existing mirror and isolated runner. See #25.

### Enforce simulated episode time and usage budgets

Supply an episode-local ledger with explicit logical time, integer prices, quota and usage limits. Reject unpriced usage. Test boundary equality, unknown units, negative input, quota exhaustion and that rejected events leave state unchanged.

The ledger neither changes service clocks nor predicts Azure invoices. See #68, #88 and #158.

### Evaluate equivalent outcomes across provider adapters

Define a cloud-neutral contract for a private object read, preserved data and clean redeployment. Keep provider identifiers and missing capabilities explicit. Exercise two synthetic adapters and distinguish unsupported, error, failed and passed checks. Refuse missing evidence.

Only Azure has a first implementation target. A synthetic adapter is never evidence of cloud support.

## Release gates

| Decision | Required evidence | Stop condition |
| --- | --- | --- |
| Offline execution | Inspect network configuration, redirect test and isolated workers with disposable data | External fallback, credentials in a report, shared state or cleanup failure |
| Correct grading | Reference repair plus intentionally broken controls for access, data loss, hard-coded names and manual-only changes | A broken control earns full credit or a known valid repair fails |
| Cloud agreement | Held-out paired outcomes, request versions, reference date, mismatch review and excluded counts | Any unexplained local pass paired with an Azure failure blocks that task family |
| Repeatability | Per-seed outcomes across repeated clean starts and unrelated concurrent workers | Results depend on worker ordering or previous tasks |
| Scale | Publish workload, hardware, throughput, memory and p50/p95 reset latency at increasing concurrency | Isolation or correctness changes under load |

Report false passes divided by conclusive Azure failures and false rejections divided by conclusive Azure successes, using paired trials only. Report unmatched and inconclusive rows separately. An empty denominator is unknown. Also report how often a local pass fails on Azure. Single-request agreement cannot establish workflow fidelity.

## Integration and rollback

Run each scoped test on its own branch. On a disposable combined branch, run repository tests and both positive and negative controls. Repeat after upgrades to the provider mirror, emulator or grader. Store raw artifacts privately and publish only sanitized counts and reproduction instructions. On a disagreement, quarantine the task, preserve the seed and both observations, fix the emulator or grader and replay the frozen cases. Keep these additions opt-in. Revert the affected integration independently without changing the default runtime or the capture baseline.
