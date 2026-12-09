# State format

GlobalStack keeps its state in memory. When `GLOBALSTACK_STATE_DIR` is set, it also saves that state to `state.json` in that directory and loads it at the next start; see [Configuration](configuration.md#persistent-state). This page describes the file.

The file is written to a temporary name, flushed and renamed, so a crash during a save leaves the previous file in place. It is created readable by its owner only.

## Document

A state document is one JSON object.

| Field | Meaning |
|---|---|
| `format` | Always `globalstack-state`. |
| `version` | Format version, an integer. The current version is `1`. |
| `savedAt` | When the document was written, as an ISO 8601 timestamp. |
| `generator` | Optional. The program that wrote the document, for example `globalstack-azure/0.1.3`. |
| `subscriptionId` | The default subscription of the store. |
| `resourceGroups` | Resource groups. |
| `resources` | Resources, including child resources and stored settings documents. |
| `deployments` | Template deployments. |
| `deploymentOperations` | The operations of each deployment. |
| `searchKeys` | Key generations of Azure AI Search services. |
| `deletedVaults` | Soft-deleted Key Vaults. |

Each section is a list of `{ "key": "...", "value": { ... } }` entries. The key is the lower-case resource ID the store uses; the value is the stored record.

## What is not saved

- Data-plane contents: blobs, queue messages, table entities, secrets, keys and certificates.
- Operations that were still running, and the request history.
- Anything that depends on a running process, such as a started site. Sites and plans get a new generation when state is loaded.

A resource that was still provisioning when it was saved continues from where it was the next time it is read.

## Versions

A reader accepts a document whose `version` is equal to or lower than the version it knows. A missing section is read as empty, so a later version may add sections without breaking older documents.

A document with a higher `version` is rejected with `UnsupportedStateVersion` and nothing is loaded. A document that is not valid JSON, has another `format`, or has a malformed section is rejected with `InvalidStateFile`. In both cases the store keeps what it held before.

The version goes up when a change would make an older reader load the document wrongly. Adding an optional field or section does not change it.

## Sensitive content

A state document holds everything the management API can return for the saved resources, including application settings and connection strings. Treat it like the data it describes.
