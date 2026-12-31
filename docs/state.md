# State format

GlobalStack keeps its state in memory. When `GLOBALSTACK_STATE_DIR` is set, it also saves that state to `state.json` in that directory and loads it at the next start; see [Configuration](configuration.md#persistent-state). This page describes the file.

The file is written to a temporary name, flushed and renamed, so a crash during a save leaves the previous file in place. It is created readable by its owner only.

## Commands

These commands work on a running instance, with or without a state directory.

```bash
npx globalstack state export seed.json
```

```bash
npx globalstack state import seed.json
```

```bash
npx globalstack state reset
```

`export` writes the current state to a file readable by its owner only; `-` writes to standard output. `import` replaces everything the instance holds with the file, and `reset` removes every resource. Both tell the local data planes, so a vault or storage account that is imported answers on its endpoint and one that is removed stops answering. Export replaces regular files atomically and refuses symbolic links. Import checks the state format before sending data. Pass `--endpoint <url>` for an instance that is not on the default port.

`reset` here is not a return to the just-started state: Azure Policy resources, objects created through Microsoft Graph, logs, metrics and run histories stay. To return to a state you saved, use a [named snapshot](#named-snapshots). The grader interface has a reset that rebuilds the instance, for evaluations; see [Grader interface](evaluation/grader-interface.md#post-graderv1reset).

The commands call `/_globalstack/state` on the management API (`GET`, `PUT` and `DELETE`), which requires the local access token. When the [grader interface](evaluation/grader-interface.md) is enabled, that route answers `403` unless `GLOBALSTACK_ALLOW_AGENT_ADMIN=1`. A file of up to 256 MiB can be imported.

## Named snapshots

A snapshot keeps the state of a running instance under a name, so that you can change it and come back:

```bash
npx globalstack snapshot save before-test
npx globalstack snapshot restore before-test
```

`globalstack snapshot list` shows the snapshots, and `globalstack snapshot delete <name>` removes one. A name is 1 to 63 lower-case letters, digits and hyphens. Saving under an existing name replaces it, and a snapshot can be restored more than once.

A restore replaces everything the instance holds. The new state is built before the old one is given up, so for a moment the instance holds both in memory. With [Docker workloads](configuration.md#docker-workloads), or while the instance has a PostgreSQL or MySQL database, the old state has to go first: a restore that then fails ends the process, and `state.json` keeps the state from before. It returns the resources, deployments, data-plane contents, Azure Policy resources, Microsoft Graph objects, logs and metrics as they were saved, and removes what was added since. `restore` prints what a snapshot does not hold, such as messages of the Service Bus and Event Hubs emulators; those areas are as after a start. Cosmos DB items in PostgreSQL and containers of Docker workloads are outside a snapshot, and a restore warns about them. If it cannot finish, for example because the state directory is full, the instance keeps the state it has. Open connections are closed, and Entra tokens issued before the restore stop working. With a state directory, `state.json` is rewritten to the restored state. While the new state is being prepared, a second restore is answered `409`, and other HTTP requests that can write are answered `503` with `Retry-After`. Reads still get the old state.

**Snapshots stay in the memory of the instance and are gone when it stops.** They hold secrets, such as Key Vault values and account keys, and are never written to disk. To keep a state across restarts, or to move it, use `globalstack state export`. An instance keeps at most 16 snapshots with 256 MiB together.

The commands call `/_globalstack/snapshots` on the management API with the local access token. With the grader interface on, that route answers `403` whatever `GLOBALSTACK_ALLOW_AGENT_ADMIN` says, because the grader has [snapshots of its own](evaluation/grader-interface.md#snapshots). No evaluation profile serves it.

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
| `deletedServices` | Deleted API Management services awaiting purge or recreation. |
| `resourceTimes` | Optional. Creation and last-write times of resources. |
| `dataPlanes` | Optional. Contents of the local data planes: `storage`, `keyVault`, `appConfiguration`, `search`, `digitalTwins` and `registry`. |

Each section is a list of `{ "key": "...", "value": { ... } }` entries. The key is the lower-case resource ID the store uses; the value is the stored record.

Records are loaded as written and are not validated again as a request would be. One thing is normalised, in `resources` only: a provider namespace or type name that GlobalStack lists is read in the listed spelling in the record's `type` and `id`, whatever case the file has. A deeper field of the wrong type can make requests that read it answer `500`. IDs inside a record's properties and in other sections are left as written.

A stored resource group whose name Azure does not allow stays readable, taggable and deletable; the name is checked only when a group is created. A name that holds a slash, which earlier versions accepted, cannot be named by any request. Such a group is loaded with a warning; rename it in the file, or reset the state.

Each list in `dataPlanes` holds `{ "name": "...", "contents": { ... } }` entries, one per storage account, vault, configuration store, Search service, Digital Twins instance or container registry. Values that JSON cannot hold are written as an object with one `$` property: `$bytes` (base64), `$map`, `$set`, `$bigint`, `$date`, `$number`, `$undefined` and `$key` (a PEM key). Contents whose resource is not in the document are skipped with a warning.

## What is not saved

- Contents of services other than Blob, Queue and Table Storage, Key Vault, Container Registry, App Configuration, AI Search (indexes and documents) and Digital Twins. Pending registry uploads are excluded.
- Operations that were still running, and the request history.
- Anything that depends on a running process, such as a started site. Sites and plans get a new generation when state is loaded.
- Azure Policy definitions, assignments and exemptions, objects created through Microsoft Graph, the Azure activity log, metrics and logs.

A resource that was still provisioning when it was saved continues from where it was the next time it is read.

A [grader snapshot](evaluation/grader-interface.md#snapshots) holds a state document and, beside it, the Azure Policy state and the Azure activity log. It is kept in memory in another encoding and is not a file in this format. The format itself did not change, so earlier export files import as before.

A private DNS network link whose delete is still running is left out of a saved state, as if the delete had finished.

A named snapshot holds the same as a grader snapshot, and Microsoft Graph objects too.

A Key Vault key made through the management API or a template gets its RSA pair on the first request that needs it: reading that key, or an operation with it. Until then the key list and the answer to a delete show it without `n` and `e`, and a state document holds it without a pair, so two instances that load the same document make different pairs. A grader snapshot taken before the first use restores to the same pair every time, until the snapshot is deleted or replaced or the process ends. One snapshot keeps this for 1,000 such keys and answers with a warning when there are more.

With a state directory, a grader reset rewrites `state.json` to what a first start on an empty directory writes, and a snapshot restore rewrites it to the restored state.

## Versions

A reader accepts a document whose `version` is equal to or lower than the version it knows. A missing section is read as empty, so a later version may add sections without breaking older documents.

A document with a higher `version` is rejected with `UnsupportedStateVersion` and nothing is loaded. A document that is not valid JSON, has another `format`, or has a malformed section, resource or resource group is rejected with `InvalidStateFile`. In both cases the store keeps what it held before.

The version goes up when a change would make an older reader load the document wrongly. Adding an optional field or section does not change it.

## Sensitive content

A state document holds everything the management API can return for the saved resources, including application settings and connection strings. Treat it like the data it describes.

Saved state includes committed registry layers, manifests and tags, as well as active and soft-deleted certificate versions and their private keys. Keep state files and exported copies private.
