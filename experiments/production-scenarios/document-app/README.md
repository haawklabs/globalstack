# Document application components

These are shared application artifacts under development. Neither complete
scenario has been deployed or passed. Components use configuration supplied by
the deployment, without Azure-versus-emulator branches.

The [scanner](scanner/README.md) invokes actual native engines and extraction
tools. The PostgreSQL repository retains the original blueprint's document ID,
blob URL, filename, scan status, malware flag, extracted text and processing
timestamp. It adds tenant, immutable source revision, source ordering, engine
results, extraction provenance and signature provenance.

`commitRevision` locks the logical document and commits metadata, immutable
revision evidence and its outbox event in one transaction. Concurrent duplicate
deliveries cannot create extra outbox entries. Older events are retained as
history but cannot overwrite current metadata. Pending and unresolved revisions
exclude the document from clean query results and enqueue search removal. A
successful retry can resolve the same source revision; a late pending event
cannot replace an already clean outcome. Complete attempt auditing and
operator replay still need integration with the orchestration layer.

When `DOCUMENT_EVENT_DIAGNOSTIC_ENABLED=true`, a separate Event Grid Function
validates a landing BlobCreated event and writes a marker keyed by the source
Blob name and ETag into `event-diagnostics`. An admin-key-protected status route
reads the marker through the worker's managed identity. This tests an actual
event-to-Function-to-Blob path without treating the still-incomplete production
`documentUploaded` handler as successful. The marker contains a source hash,
not document contents.

Azure documents role creation through
[`pgaadauth_create_principal_with_oid`](https://learn.microsoft.com/en-us/azure/postgresql/security/security-manage-entra-users#create-a-role-by-using-the-microsoft-entra-id-object-identifier).
The helper must run against the `postgres` database, while schema migration and
grants run against `documents`. The operator administrator is for provisioning;
the worker and ingress remain separate nonadmin principals.

Run the repository tests with Docker available:

```sh
node --test experiments/production-scenarios/document-app/repository.test.mjs
```

The test creates a temporary PostgreSQL container with random credentials,
checks concurrency, atomic rollback, stale updates, deletes and result scoping,
and removes its container in cleanup. Scanner outcomes in that database test
are explicit repository fixtures. They are not scanner or cloud evidence.

Dependencies are locked for the Node.js Functions package. Durable
Functions 3.6.0 depends on an older UUID package affected by
[GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq).
The scoped override selects UUID 11.1.1, which retains CommonJS support. A
regression verifies that recorded deterministic Durable identifiers remain
unchanged. The package audit reports no known vulnerabilities at preparation
time; CI repeats the audit and fails on moderate or higher findings.

The API authorization component verifies RS256 signatures against the configured
Entra tenant's keys, exact issuer/audience/tenant, validity times, approved client,
API role, and delegated scope or application-token claim. Group-overage tokens
are rejected until membership resolution is implemented. The application does
not trust a caller-supplied identity header or token payload without signature
verification. These are local signed-token tests, not live Entra evidence.

The API uses `ENTRA_TENANT_ID`, `API_AUDIENCE` and `API_ALLOWED_CLIENTS` for token
validation. The application registration must issue v2 access tokens with the
`Documents.Read`, `Documents.Upload` or `Documents.Delete` role. Delegated tokens
also need `Documents.Access`; application tokens need `idtyp=app`. Initial read
groups come from verified membership. Group sharing cannot be changed by
replaying an upload key. Live role assignment, consent and managed-identity
behavior have not yet been tested.

The Functions storage probe also supports `FUNCTIONS_PROBE_NATIVE_ROUTING=1`.
With `FUNCTIONS_PROBE_ORCHESTRATION=1`, it binds the native container to the shared
Functions router, creates a local ARM plan/site, checks native key enforcement,
executes the expected failed orchestration, stops the worker and deletes the
site. The last two operations must return 502 and 404 through the facade.
No Azure resources are created. This remains a storage-only failure diagnostic;
the operator owns the container and supplies its settings. It does not exercise
automatic deployment, Event Grid delivery or downstream document processing.

The SDK identity test now uses GlobalStack's managed identity service instead
of a token-issuing test fixture. `DefaultAzureCredential` obtains a signed token
through the standard App Service environment variables. The existing source
adapter then reads current and historical Blob bytes over certificate-verified
HTTPS. Removing the scoped Blob role denies both reads and writes even with a
cached token. The test supplies local DNS routing through the SDK transport;
container networking and automatic worker provisioning remain separate work.

Add `FUNCTIONS_PROBE_IDENTITY=1` to the native-routing probe to configure a local
managed identity endpoint and a certificate-verified Blob endpoint in the native
container. The probe executes the unchanged source adapter and Azure SDK inside
that running image. It verifies range reads, historical reads after overwrite
and deletion, then denies reads and writes after the ARM role is removed. No
custom SDK transport or application emulation branch is used in this container
check. It remains an adapter diagnostic invoked inside the image, not a
successful Event Grid-to-scanner workflow or automatic worker deployment.
Temporary identity headers and TLS private keys are removed during cleanup.

The optional native database diagnostic (`FUNCTIONS_PROBE_IDENTITY=1` and
`FUNCTIONS_PROBE_DATABASE=1` on `functions-storage-probe.mjs`) executes the
unchanged application database adapter inside the native Functions image.
It retrieves a secret using a signed local managed-identity token, verifies
PostgreSQL TLS, and applies the schema to a disposable native PostgreSQL fixture.
It also checks rejection of an untrusted database certificate and denial after
removing the Key Vault secret role. This diagnostic uses `docker exec`; it does
not prove that the Event Grid handler reaches the database. The database is not
created through ARM and no live Azure PostgreSQL comparison is claimed.

`FUNCTIONS_PROBE_SEARCH=1` adds a native-image Search SDK diagnostic to the
identity probe. It exercises TLS, signed credentials, schema creation, document
upload/query, read-only access and role removal. These calls run through
`docker exec`, not the deployed document handler, and do not establish an
Azure Search comparison or completed outbox delivery.

## Rejected upload transport

The ingress application accepts files up to 10 MiB. After authenticating the
caller, a recognized document upload declaring more than 10 MiB and at most
11 MiB is discarded without retaining its bytes before returning HTTP 413.
The discard has a five-second absolute deadline. Larger declarations are
rejected immediately. Disconnects, truncated bodies and timeouts release the
request's admission slot. Unauthenticated requests are not drained.

## Private event replay diagnostics

When `DOCUMENT_EVENT_DIAGNOSTIC_ENABLED=true`, the deployed document handler also retains bounded original event envelopes and duplicate-handler receipts in the private `event-diagnostics` container. Conditional receipt writes have a three-second settlement limit and cancellation request. Diagnostic failure does not prevent normal document processing; a transport that ignores cancellation may still complete a late receipt write. Receipt readers must verify the stored event digest and source binding, including when a conditional write reports an existing receipt. These artifacts support deliberate operator replay tests, not a claim that the event service itself retried delivery. They are deleted with the workload storage account and must not be published with credentials or document content.

### Read-only Key Vault diagnostic

`DOCUMENT_KEY_VAULT_DIAGNOSTIC_ENABLED=true` registers the host-admin-only GET route `/api/key-vault-diagnostic/{probe}` for `authorized` and `denied`. Configure `KEY_VAULT_ENDPOINT`, `DOCUMENT_KEY_VAULT_ALLOWED_SECRET` and `DOCUMENT_KEY_VAULT_DENIED_SECRET` using generated pilot secrets only. The worker uses its assigned `AZURE_CLIENT_ID` and the normal Key Vault HTTPS endpoint. The caller supplies `x-expected-secret-sha256`; a successful read returns a comparison boolean. Values, tokens and upstream error bodies are never returned. This diagnostic does not prove the document event path or private networking.
