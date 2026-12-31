# Azure Data Plane

Owns local Azure data-plane adapters and bounded runtime facades.

Key responsibilities:

- official-emulator wiring where available
- local bounded data-plane routers where GlobalStack claims support
- service-specific runtime helpers used by parity packs

Source lives under `src/`.

## Search and API Management startup

`npm run hybrid:emulator` starts Search and API Management listeners along with
the existing routers. ARM resource create/update/delete operations synchronize
the runtime. Updating a service preserves its existing indexes or APIs.
`npm start` remains the smaller management-only entrypoint.

API Management forwards HTTP/1 requests for configured API operations to the
API's `serviceUrl`. It preserves payload bytes, method, query parameters and
backend status/body, removes hop-by-hop headers, and returns redirects without
following them. Operations support literal paths, whole-segment parameters,
wildcards and required query parameters. Missing operations are rejected.
The default local limits are 8 MiB per request, 32 MiB per response and a
30-second total backend deadline. These are local operational limits, not Azure
tier limits. Connection failures and timeouts cannot become successful metadata
responses.

This is not full APIM policy support. Inbound policies cover JWT validation, rate
limits, CORS, headers, query parameters, URL rewriting, request bodies, `choose`,
managed identity authentication and the AI gateway policies. A policy with an
unsupported element is refused when it is saved. The list is in
`src/apim-policy.mjs`.

Operator-supplied backend URLs can access the host's
network; restrict egress and use trusted configuration. No redirect is followed
automatically and URL-embedded backend credentials are rejected.

The process-level regression starts the ordinary emulator entrypoint, deploys
resources over ARM, indexes a document, delivers a correlated request to an
actual HTTP backend, breaks/restores its URL, and checks deletion. This is a
local component flow, not completion of either production application scenario.

## Bounded Search query evaluation

The local query evaluator supports plain token matching, `searchMode`,
`searchFields`, full-query fuzzy terms with zero to two edits, pagination,
retrievable-field projection and requested result counts. Fuzzy terms support
adjacent transpositions and at most 50 dictionary expansions. It uses a simple
Unicode tokenizer, not Azure's complete analyzer/Lucene implementation. Text
queries are ranked with BM25. Language analyzers, phrases, Boolean syntax,
wildcard expressions and fielded syntax are not implemented.

One explicit vector query against one cosine field runs an exhaustive nearest
neighbor calculation with the configured dimensions and requested `k`. Scores
use `1 / (2 - cosineSimilarity)`. It does not model HNSW graph construction,
approximate recall or Azure performance. Text and vector
queries can be combined, and semantic ranking needs `GLOBALSTACK_LOCAL_MODELS_URL`.
Integrated vectorization and additional query options return an explicit 501. Unsupported options must not silently become successful
unfiltered or unrelated result sets. These limits remain gaps for complete
application search workloads.

The initial local bounds are 32 query terms, 255 characters per term, 50 default
results and 1,000 maximum results per page. They are operational limits, not
claims about the full Azure service. Sources:
[fuzzy queries](https://learn.microsoft.com/en-us/azure/search/search-query-fuzzy),
[vector ranking](https://learn.microsoft.com/en-us/azure/search/vector-search-ranking),
and [Search REST parameters](https://learn.microsoft.com/en-us/rest/api/searchservice/documents/search-post?view=rest-searchservice-2024-07-01).

## Native Functions worker binding

The emulator can route a registered ARM Function App to an externally managed
native Functions host. Set `GLOBALSTACK_FUNCTIONS_WORKERS_FILE` to an operator
JSON file before starting `apps/emulator/server.mjs`:

```json
[
  {
    "appResourceId": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/example/providers/Microsoft.Web/sites/example-worker",
    "origin": "http://127.0.0.1:8080"
  }
]
```

Use the actual site ID and worker address. This is emulator configuration, not
an application setting or an IaC branch. Origins must use loopback or private
IP addresses and contain no credentials, path, query or fragment. The operator
starts and configures the worker separately. ARM site creation enables routing;
site deletion removes routing but does not own or terminate that worker.

For a bound site, HTTP and Durable requests reach the native host with their
body, application hostname and authentication headers. Host responses are
returned with a fixed allowlist of HTTP, authentication, tracing, CORS and security
headers. Custom response headers outside that list are not forwarded.
Authentication failures are preserved. Redirects are not followed.
Requests are bounded to 12 MiB and 120 seconds. The forwarding layer buffers a
bounded request body before submitting it once. This preserves early application
rejections when the upstream closes its upload side. It adds upload latency and
uses memory proportional to the request size, with a temporary copy during
assembly. A shared 128 MiB admission budget reserves space for both copies across
Functions and Container Apps requests. Exhaustion returns HTTP 503 and releases
the reservation on completion, disconnect or timeout. Upstream processing begins
after the full request body arrives. This does not provide streaming-upload parity. Response bodies remain
streamed without decompression. Unavailable workers return 502;
timeouts return 504. These failures never fall back to the metadata simulation.
SCM package deployment and individual function key management return 501 for
bound sites because those native management paths are not implemented. Host key
listing can use the native management API as described below. Function calls and SCM package deployment of unbound sites return 501.

This binding does not provide automatic container provisioning, package
installation, app-setting synchronization, Azure managed identity, scaling,
restart durability or full Azure Functions parity. The native host probe uses
GlobalStack Storage and can exercise real Durable execution. Its intentionally
missing downstream service settings produce a failed orchestration, not a
completed document pipeline. See [service scope](../../docs/SERVICE-SCOPE.md).


For native `POST {siteId}/host/default/listKeys`, add `masterKeyFile` to the
binding. It must be an absolute path to a private file (mode 0600 or stricter)
containing the native host's current master key. The credential is read for each
lookup. The emulator checks it against the native host, reads the host function
and system keys, and returns the ARM host-key shape with `Cache-Control: no-store`.
It does not generate replacement keys. Missing configuration returns 501;
unavailable hosts, refused credentials, unsafe file permissions, malformed
responses or redirects return 502 without returning cached keys. Responses are
bounded to 64 KiB and each native request has a ten-second deadline. Key creation,
rotation, deletion and individual function-key listing remain unsupported.

The master key file is operator-owned configuration. It is never part of IaC,
application artifacts, logs or committed evidence. Protect access to the local
ARM endpoint because a successful host-key listing intentionally returns secrets.
The probe creates this file privately and removes it during cleanup. Host
management routes and key scopes follow Microsoft's [host API](https://github.com/Azure/azure-functions-host/blob/dev/src/WebJobs.Script.WebHost/Controllers/KeysController.cs)
and [Functions key documentation](https://learn.microsoft.com/en-us/azure/azure-functions/function-keys-how-to).

### Blob token authorization

`GLOBALSTACK_STORAGE_TOKEN_TRUSTS_FILE` optionally names a JSON array of operator-controlled trust entries. Each entry requires `issuer` (an HTTPS issuer identifier), `tenantId`, `subscriptionIds`, and `jwks.keys`. Keys must be public RSA signing JWKs with unique `kid` values, `alg: RS256`, `use: sig`, and at least 2048-bit moduli. Private key fields are rejected. No remote discovery or token-supplied key URL is followed. The runtime API accepts the same array as `storageTokenTrusts`.

Blob requests validate the token signature, issuer, storage audience, tenant, principal UUID, and required `iat`, `nbf`, and `exp` timestamps. Trust is restricted to the configured subscriptions. Successful authentication still requires a currently deployed Storage Blob Data Reader, Contributor, or Owner assignment at an applicable scope. Container-scoped assignments cannot access sibling containers. Removing an assignment takes effect on the next request, including requests using cached tokens. Unsupported conditional assignments do not grant access.

The supported permission mapping covers existing Blob and container read, list, write, metadata, lease, and delete operations. Reader assignments grant only reads and lists. Unknown operations fail closed. Group membership, custom roles, deny assignments, ADLS ACLs, account-specific token audiences, and Azure role propagation timing are not modeled by this path. Storage Blob Data Owner supports the implemented operations, not unimplemented ADLS ownership operations. This is local authorization support, not Entra federation or a complete network-isolation model. Shared Key and SAS remain separate paths.

The SDK integration test uses `DefaultAzureCredential` against a loopback App Service identity protocol fixture, actual signed tokens, certificate-verified HTTPS Blob requests, and a sample Blob source adapter. It verifies historical bytes and role revocation. The fixture supplies identity and transport configuration externally; automatic worker identity provisioning and paired Azure authorization measurements remain pending. It does not establish a complete application scenario as passed.

Contract references: [Microsoft Entra authorization for Storage REST](https://learn.microsoft.com/en-us/rest/api/storageservices/authorize-with-azure-active-directory), [built-in Storage roles](https://learn.microsoft.com/en-us/azure/role-based-access-control/built-in-roles/storage).

### Blob download ranges

Current and historical Blob downloads support bounded and open-ended byte ranges, `x-ms-range` precedence, HTTP 206 with the selected bytes, HTTP 416 past the end, and requested MD5 integrity checksums up to 4 MiB. The standard-header fallback for malformed, reversed and suffix ranges follows the retained Azure capture. Multiple ranges return 400. Unknown custom-header syntax and CRC64 requests remain explicitly unsupported.

The range regression compares response status, successful bytes and selected headers against `fixtures/azure-scenario-captures/blob-range-responses.json`, a sanitized excerpt of Azure responses and the pre-fix GlobalStack response. One known difference remains: integer-overflow ranges receive Azure front-end HTML, while GlobalStack returns XML `InvalidHeaderValue` with the same HTTP 400 status. This is a measured component contract, not complete Blob protocol parity.

### Storage events to native Functions

Storage system-topic subscriptions can target an existing `Microsoft.Web/sites/functions` resource with an Event Grid trigger and an operator-bound native worker. The destination uses the standard `AzureFunction` resource-ID shape. Blob writes generate the event from the actual stored bytes and ETag; subject and event-type filters control delivery. The router reads the native host's Event Grid system key and posts to its real Event Grid webhook. Request bodies cannot select a network origin, redirects are rejected, and keys are excluded from delivery diagnostics.

Delivery records an accepted HTTP response separately from any business workflow result. Failures retain the same event ID through bounded retries; the local implementation permits at most eight concurrent native deliveries. Removing a subscription prevents subsequent delivery, and runtime disposal cancels pending requests. Function batching, identity-based Event Grid delivery, private-endpoint networking, persistent retry state, dead lettering, and Azure retry timing/status-specific policy remain unsupported. This path requires explicitly registered function metadata and does not yet discover functions from an installed package.

Protocol reference: [Event Grid triggers in Azure Functions](https://learn.microsoft.com/en-us/azure/azure-functions/event-grid-how-tos).

### Local managed identity service

`createManagedIdentityService` in `managed-identity-service.mjs` provides a
bounded App Service token endpoint for operator-bound local workloads. It uses
the live resource store to resolve system identities and attached user
identities. The operator supplies a tenant, permitted subscriptions and resource
audiences. The default audience is Azure Storage. Unsupported audiences return
501 instead of issuing an unrestricted token.

After creating the ARM site, call `service.bind(siteId)` and serve the returned
`handler` on an isolated workload-network listener. Inject that listener's
`/MSI/token` URL as `IDENTITY_ENDPOINT` and the binding's `identityHeader` as
`IDENTITY_HEADER` into the worker environment. Never publish this endpoint or
put the header in application code, reports or ARM outputs. Pass `service.trust`
to the Blob router's token trusts. The application can use the normal Azure SDK
credential chain. The signing key is generated in memory and is not exported.

Bindings use independent random headers. Rebinding rotates the header and
revokes the previous handler. Identity removal or resource deletion prevents new
token issuance. Call `revoke()` when a worker stops and `dispose()` when its local
platform stops. Already issued tokens remain valid until expiry unless the data
plane denies their permissions. The default lifetime is five minutes.

The endpoint implements `GET /MSI/token`, API version `2019-08-01`, and explicit
user selection through `client_id`, `principal_id`, `object_id` or `mi_res_id`.
It checks current attachments rather than trusting a caller-supplied principal.
It follows the [documented App Service request shape](https://learn.microsoft.com/en-us/azure/app-service/overview-managed-identity#rest-endpoint-reference).
Its error envelopes, timing, identity cache and claims are not a measured Entra
replica. It does not federate with Azure, implement app roles or group claims,
provision containers, or configure their network automatically. The resource
store's identity lifecycle also needs paired testing before a broader claim.

### Key Vault workload secret operations

`keyVaultTokenTrusts` on the emulator runtime, or
`GLOBALSTACK_KEY_VAULT_TOKEN_TRUSTS_FILE` on the application server, enables signed
workload authentication for Key Vault. It uses the same pinned-key trust schema
as Blob storage, with the `https://vault.azure.net` audience. When enabled, the
legacy local tokens and inspection routes cannot authorize secret access.

The bounded permission path supports named-secret and version reads, secret
metadata listing, and named-secret PUT and DELETE. Key Vault Secrets User grants
reads and metadata listing. Key Vault Secrets Officer also grants the supported
mutations. A secret-scoped role cannot grant vault-wide listing. Metadata listings
do not return secret values. The vault must explicitly use RBAC. Secret, vault
and ancestor scopes are checked against current ARM role assignments. Wrong
issuer, signature, audience or tenant is denied. Role removal takes effect on
subsequent requests, including a cached access token. Role definitions follow
[Azure RBAC](https://learn.microsoft.com/en-us/azure/role-based-access-control/built-in-roles/security#key-vault-secrets-officer).

Keys, secret recovery and purge, other roles, legacy access policies and private
network authorization are not implemented for workload tokens. Unsupported
operations and network configurations return 501. Conditional role assignments
cannot grant access. This feature does not claim Azure error-message, permission
propagation, private endpoint or complete Key Vault parity. Paired Azure testing
and end-to-end application workflows are still required.

The optional `keyVaultRouter` callback on `createNativeFunctionsPlatform` maps
the standard `AzureWebJobsSecretStorageType=keyvault` host configuration to a
deployed RBAC vault in the workload subscription. Its router must have signed
workload authentication enabled. TLS forwarding preserves the Azure hostname;
the platform supplies the local port and certificate trust. Private host
readiness observes only the canonical enabled host key in that vault and does
not seed a key or fall back to Blob keys in Key Vault mode. Transport and
permission tests do not establish real Functions-worker or Azure conformance;
those qualifications remain required.

### Search workload-token subset

`createEmulatorRuntime({ store, searchTokenTrusts })` and
`GLOBALSTACK_SEARCH_TOKEN_TRUSTS_FILE` enable signed workload-token authorization
on the Search data plane. Trust entries use the same pinned public RS256 key,
issuer, tenant and subscription configuration as Storage. Tokens must target
`https://search.azure.com`. In this mode a legacy token or arbitrary API key
cannot authorize a request. The deployed service must enable role authentication.

The implemented built-in roles are Search Service Contributor for supported
index-schema operations, Search Index Data Contributor for document writes and
queries, and Search Index Data Reader for supported queries/counts. Assignments
can target a deployed service or an existing index. Index-scoped assignments
require the runtime Search router to be supplied to the ARM handler; the main
emulator entrypoint wires this automatically. Role removal affects subsequent
requests. Service management alone does not grant document access.

This is a bounded local implementation of the [documented role model](https://learn.microsoft.com/en-us/azure/search/search-security-rbac).
Live Azure claim, error-envelope, propagation-delay and permission parity remain
unverified. Custom roles, assignment conditions, private-network/IP-rule checks,
indexers and unsupported operations are rejected in this mode. The legacy
router remains a permissive local fixture surface when no token trusts are
configured; its acceptance is not evidence of identity authorization.

### Experimental authenticated Service Bus sending

`service-bus-amqp-gateway.mjs` implements a bounded TLS/CBS queue-send transport.
It verifies configured workload-token trust and current Sender role assignments,
rejects client SAS and unsupported message semantics, and acknowledges a send only
after the operator-selected backend acknowledges it. Namespace or queue replacement
invalidates an existing authorization binding. Receive links and sessions
work when the caller supplies a backend for them. Management operations, scheduling
and transactions are not implemented by this gateway.

The local limits are 16 connections and aggregate pending sends, 16 link opens and
8 queue grants per connection, 256 KiB per encoded send and 8 MiB of received AMQP
bytes per connection lifetime. A client must reconnect after reaching that last
limit. Timed-out sends are unconfirmed because a backend might commit after losing
its acknowledgement. They must not be reported as definitely absent or accepted.

The test helper `packages/conformance/src/support/isolated-service-bus-backend.mjs`
starts digest-pinned Microsoft broker and SQL containers on a unique internal
Docker network. It is not part of the npm package or the container image. Its host-side client uses the
private bridge address on Linux. No broker ports or SAS credential are exposed to
worker containers. Cleanup targets only those two containers and their network.
This backend's default queue message lifetime is one hour, shorter than Azure's
default. Workloads that need longer retention are not covered.

Run the protocol and authorization tests with:

```sh
node --test packages/conformance/src/service-bus-gateway.test.mjs
```

The optional real-broker test needs the two pinned images already available and
at least 40 GiB free before startup:

```sh
GLOBALSTACK_SERVICEBUS_BACKEND=official node --test packages/conformance/src/service-bus-gateway.test.mjs
```

These probes use the real Azure SDK with a synthetic token credential and a custom
transport address. They do not establish unchanged production-worker integration,
Azure comparison, receive/dead-letter behavior, retention parity or full scenario
completion. Production-worker wiring remains disabled pending those checks.

The optional native Functions platform adapter can resolve one explicitly selected,
deployed Service Bus namespace per worker network. It preserves the application
namespace setting, supplies managed-identity credentials through the local identity
endpoint, and routes AMQPS port 5671 outside application code. The selected backend
must validate the deployed queue configuration before authentication and before
sending. The pinned Microsoft backend accepts only its documented PT1H test queue
configuration and rejects P7D, sessions, duplicate detection, partitioning,
forwarding and unknown settings. It is not enabled in the default runtime
configuration.


## IoT Hub devices, routing and C2D

`apps/emulator/server.mjs` serves the IoT Hub service and device REST surface on
`GLOBALSTACK_IOTHUB_PORT` (default 10015) and an MQTT 3.1.1 device endpoint on
`GLOBALSTACK_IOTHUB_MQTT_PORT` (default 8883, `off` disables it). The MQTT
listener is TLS only and also accepts MQTT over WebSockets on
`/$iothub/websocket`. Set `GLOBALSTACK_IOTHUB_TLS_CERT_FILE` and
`GLOBALSTACK_IOTHUB_TLS_KEY_FILE` to use your own certificate; otherwise a
self-signed certificate for `*.azure-devices.net` is generated with `openssl`
and its path is logged so clients can trust it.

Devices connect with client id `{deviceId}`, username
`{hub}.azure-devices.net/{deviceId}/?api-version=...` and a SAS token signed
with the device's symmetric key. Supported topics are telemetry with property
bags, C2D (`devices/{id}/messages/devicebound/#`), twin GET, reported patches,
desired notifications and direct methods.

Services send C2D messages with `POST /devices/{id}/messages/devicebound`
(raw body, `iothub-messageid`, `iothub-ack`, `iothub-app-*` headers) in place
of the AMQP link, read feedback from `GET /messages/serviceBound/feedback`, and
invoke direct methods with `POST /twins/{id}/methods`.

Routes and endpoints come from the hub's `properties.routing`. Event Hubs
endpoints deliver into the in-process Event Hubs router (namespaces and event
hubs deployed through ARM), Storage endpoints write JSON-lines blobs into the
local Storage emulation, and Service Bus or Cosmos DB endpoints are recorded
as gaps. `GET /_globalstack/routing?api-version=2021-04-12` lists deliveries, and the built-in events
endpoint plus custom event hubs are readable at
`/_globalstack/event-hubs/namespaces/{ns}/eventhubs/{hub}/events?partitionId=N`.
See [service scope](../../docs/SERVICE-SCOPE.md) for what is not emulated.
