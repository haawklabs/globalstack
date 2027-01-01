# Azure Parity Job

The captures in `fixtures/azure-captures/` record what Azure answered on the day they were taken. Azure changes. The `Azure parity` workflow runs once a month and has two jobs:

- **Recorded Azure answers** always runs and needs no Azure account. It runs `npm run verify:rechecks`, which compares GlobalStack with recorded Azure answers, and fails when they differ. While the live check is off, a job after it reports its result to the `azure-parity` environment, which the repository page shows. A successful status means that GlobalStack matches the recorded answers. Its description says that the live check is off.
- **Live Azure** re-sends a safe subset of the recorded requests to Azure and reports how many still get the same answer, per capability, so stale evidence is visible. It runs only when the repository variable `AZURE_PARITY_LIVE` is `true`, and is skipped otherwise. A green run with a skipped live job says nothing about changes in Azure since the recordings.

The rest of this page describes the live job.

## What It Does

`scripts/conformance/check-azure-parity.mjs` reads every capture, keeps the ones that are safe to send again, and sends each to `https://management.azure.com` with the subscription and resource group of the job in place of the recorded placeholders. It compares status, error code and message text with the capture. Identifiers, resource group names and timestamps are masked on both sides before the message comparison.

It writes `dist/azure-parity/report.json` and `report.md` with, per capability and in total: sent, same status and code, same message, changed (capture id, recorded and current status and code), and skipped with the reason.

Drift is a report, not a failure. The script exits `0` when it ran, `2` when it could not run (missing configuration, no token, unreadable resource group, masking failure), and `3` when a resource it had to delete could not be verified as gone.

## What It Proves and What It Does Not

- A capture in the "same" column still describes Azure for that request, in the job's subscription and region, on that day.
- A capture in the "changed" column needs a new capture and a review of the local expectation derived from it. The job never edits fixtures or expectations.
- Nothing is learned about success paths, defaults, asynchronous operations or data-plane behavior. Requests that create resources are never sent.
- A skipped capture is unchecked, not confirmed. With the default selection 435 of 932 captures are eligible and one run sends at most 200, spread over all capabilities.
- An answer that differs can come from the subscription (provider registration, quota, policy) and not from a change in Azure. Read the changed list before recapturing.

## Safety Rules

Selection, in `selectForReplay`:

- Never a capture classified `capture-infrastructure-gap`.
- Never a `PUT`, `PATCH` or `POST` that Azure answered with anything other than a `4xx` rejection.
- A write is sent only when its body or path is defective in itself (`missing-*`, `invalid-*`, `unsupported-*`, `empty-*` cases). Valid bodies that were rejected for another reason, such as a missing parent or an unregistered provider, are not sent, because a different subscription state could accept them.
- Reads and deletes are sent when the capture was a `4xx`, an empty list, or a `204` delete of a name that did not exist.
- Only requests scoped to a resource group. Requests whose answer may depend on a parent resource are sent only when the capture was a `404`.
- A capture whose request holds a redacted or template value is not sent.

At run time:

- The resource group must already exist. The job creates nothing, and stops before the first request if it cannot read the group.
- Before a `DELETE`, the same path is read. If anything is there, the delete is not sent.
- If Azure accepts a write it used to reject, the script deletes that resource, verifies the deletion, stops sending writes, and lists the case under "Accepted writes" in the report.
- `403` from Azure is recorded as "not authorized" and is not counted as drift, so the job identity can be limited to `Reader` on the resource group. With `Reader`, only reads and requests rejected before authorization are compared.
- At most `--limit` captures per run (default 200), a pause between requests, two retries on `429` and `5xx`, and a ceiling of three requests per planned capture including retries and probes.
- Subscription, tenant and client IDs, the resource group name, the access token and every GUID are masked in logs and reports. Output that still holds one of them after masking is not written.

Who can run it: the workflow runs only on `main` of the upstream repository, on a monthly schedule or by manual dispatch. The live job uses the `azure-parity` environment, and every live run waits for approval by a reviewer of that environment. The live job signs in with a federated identity (OIDC); no client secret exists. Pull requests cannot trigger it.

## Run It Locally

List what would be sent, without any network call or sign-in:

```bash
node scripts/conformance/check-azure-parity.mjs --dry-run
node scripts/conformance/check-azure-parity.mjs --dry-run --capability=dns-zones --limit=20
```

Send to Azure, after `az login` to a subscription you may use for this, with an existing and preferably empty resource group:

```bash
export GLOBALSTACK_REAL_AZURE_CONFORMANCE=1
export AZURE_SUBSCRIPTION_ID=<subscription-id>
export AZURE_TENANT_ID=<tenant-id>
export GLOBALSTACK_AZURE_SHARED_RESOURCE_GROUP=<resource-group>
node scripts/conformance/check-azure-parity.mjs --limit=20
```

Give the resource group a distinctive name: the name is masked wherever it appears in the output.
