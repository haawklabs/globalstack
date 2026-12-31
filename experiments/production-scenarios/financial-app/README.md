# Financial calculation component

`calculation.mjs` provides bounded decimal addition, subtraction, percentage
change and percentage-of for two explicitly cited values. It uses integer fixed-point arithmetic
with six fractional places. Percentage change is
`(current - previous) / abs(previous) * 100`, rounded to six decimal places
with half ties away from zero. Percentage-of uses `numerator / abs(denominator) * 100`
with the same rounding. Addition, subtraction and percentage-of require the same
currency, unit and period. Percentage change requires matching currency and
unit, distinct periods and a nonzero previous value. The caller must identify
which period is current and which is previous.

The calculator alone does not verify that a cited document exists or that its page
contains the supplied value. The planned ingestion and retrieval flow must
bind each operand to a verified source before an agent can call it. Passing
these local tests does not validate whether the chosen formula makes business
sense or establish Azure deployment, agent behavior or a financial-scenario
result.

`corpus/` is a deterministic seed set of 12 logical synthetic filings across
two synthetic issuers, three years and two reporting periods. One filing has a
second revision, so there are 13 physical text files. Its manifest records
SHA-256 hashes and 24 known-answer questions: 22 numerical answers, one
missing-evidence abstention and one mixed-unit rejection. One filing includes a
harmless prompt-injection fixture. The generated question values are checked
against pinned examples, and CI checks that committed files match the generator.
These plain-text fixtures do not yet exercise PDF parsing, live retrieval,
agent synthesis, Content Safety, Cosmos audit or Azure deployment.

`extract-seed-filing.mjs` parses only this fixture format. It binds each
financial value to the source-file SHA-256, document ID and page number,
rejects duplicate lines and inconsistent operating income, and ignores the
untrusted narrative on page two. The extraction test checks all 13 committed
files. This does not verify a general regulatory filing parser or establish
that an agent used the extracted facts.

`verified-seed-facts.mjs` checks each input file against the committed manifest
and parser result before exposing its facts. It selects the latest revision for
a tenant, issuer and period, and builds both calculator operands from those
verified facts. The result carries the two source-file hashes and page citations.
Tests reject changed bytes, duplicate revisions, absent facts and cross-tenant
requests. This is a local seed-corpus boundary, not live ingestion, retrieval,
or an independent verification of a real filing's origin.

`blob-seed-facts.mjs` downloads the selected tenant's seed files through
bearer-authenticated Blob HTTP and passes the downloaded bytes into the verified
fact boundary. Operator configuration selects the account, container, endpoint
and authorized corpus tenant. Caller selectors cannot override that tenant.
Requests reject redirects, missing or partial reads, changed hashes and oversized
responses. Credential acquisition and downloads share a bounded deadline.

Run `node --test experiments/production-scenarios/financial-app/*.test.mjs` from
the repository root. The Blob integration test provisions a local account and
container through the ARM interface, assigns a container-scoped role, uploads
all 13 fixture revisions through signed-token Blob requests, then reads them back
to check all 22 numerical known answers and their citations, including latest
revision selection. These are fixed calculator queries, not model responses. It also checks
changed bytes, a missing blob and revoked access. Transport tests cover redirects,
truncated responses, stalled credentials and requests, and byte limits.

This uses local signed test identities and synthetic filings. Corpus tenant
selection is an application boundary; the container role itself grants access
to all prefixes in that container. This test does not establish Azure deployment,
general filing extraction, financial API authentication, retrieval, agent
synthesis, Content Safety or Cosmos audit durability.

`calculate-and-audit.mjs` coordinates a verified, tenant-bound calculation with
an audit transport. The authorized tenant comes from operator configuration;
request selectors cannot override it. The coordinator hashes the normalized
selection and calculated result, then waits for an acknowledgement matching the
request ID, tenant and complete record hash. A missing, stalled, rejected or
mismatched acknowledgement cannot return a successful answer. Fact calculation
and audit acknowledgement share one deadline.

The coordinator tests use the committed corpus and a controlled audit transport.
They establish the application boundary only. An authenticated Cosmos HTTP
transport, durable storage, restart recovery and live Azure comparison remain
required. An acknowledgement has meaning only when the transport verifies the
committed record; this module alone does not establish database persistence.

`cosmos-audit-client.mjs` implements the application's create-and-read audit
transport. It uses an operator-selected account and partition, a workload token,
and Cosmos SQL REST item operations. A create conflict is accepted only after a
point read returns the exact same record. The client passes the returned session
token to that read and never uses upsert. Endpoint, credential, response-size
and deadline checks apply before acknowledgement. Controlled HTTP tests cover
conflicts, changed records, authorization failures, redirects and stalled calls.
They do not establish Azure Cosmos compatibility.

The separate `cosmos-item-store.mjs` backend uses PostgreSQL for atomic item
creation and partition-specific point reads. Its disposable PostgreSQL test
checks concurrent duplicate creation, conflicting writes, partition isolation,
retention across a database/container restart, scoped deletion, and an unavailable
backend. The test removes its database container and volume. An isolated HTTP handler now verifies signed workload tokens against explicit
operator trust and checks current, account-qualified Cosmos SQL data-role
assignments. It supports creation and partition point reads only. Querying,
upsert, custom roles and unsupported account/network configurations fail
explicitly. Body consumption has an absolute deadline; role and resource checks
repeat before a write. Backend response waits are bounded, but a timeout does
not prove that an underlying write was canceled.

The connected local test reads the committed synthetic corpus through
authenticated Blob HTTP, calculates a cited answer, writes its audit through
signed Cosmos HTTP, and verifies its PostgreSQL record. It also checks matching
concurrent retries, conflicting records and role revocation. Control-plane
resources and grants for the isolated Cosmos handler are explicit test fixtures.
This is not yet main-runtime or IaC deployment evidence. Container-scoped data
roles permit all partitions in that container; authorized corpus selection is
an application boundary, not a Cosmos partition-level role.

Before runtime integration, container deletion/recreation must coordinate with
storage writes or use a resource generation identifier. An outstanding write
must not reintroduce data after deletion. Retry uses the same immutable item ID
and checks the saved record after a conflict. Full financial deployment, model
synthesis, Content Safety, dashboard behavior and Azure parity remain pending.

Protocol references: [Cosmos item creation](https://learn.microsoft.com/en-us/rest/api/cosmos-db/create-a-document),
[item point reads](https://learn.microsoft.com/en-us/rest/api/cosmos-db/get-a-document),
and [authorization headers](https://learn.microsoft.com/en-us/rest/api/cosmos-db/access-control-on-cosmosdb-resources).

`cosmos-item-lifecycle.mjs` in this folder supplies the single-process queue
required for that integration. Only the tests here use it. Repeated registration
preserves the container lifetime. Deletion invalidates it synchronously, waits
for actual storage work, removes its items, and blocks the replacement lifetime until cleanup succeeds. Old queued requests
are rejected. A failed item operation can be retried without poisoning unrelated
work; failed cleanup continues to block replacement access. The PostgreSQL test
holds a real insert with a database lock, requests deletion and recreation, then
releases the insert and verifies that only replacement data remains. Container,
database and account invalidation are also checked locally.

This queue is not yet connected to the main runtime's ARM hooks. Those hooks
must await completion, include descendants on parent deletion, retain cleanup
failures for retries, and use the registered database/container spelling in item
keys. Multiple runtime processes and persisted control-plane lifetimes require
coordination in the database rather than this in-process queue.
