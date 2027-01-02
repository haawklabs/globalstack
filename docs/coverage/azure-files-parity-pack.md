# Azure Files Parity Pack

This pack is the local acceptance suite for Azure Files share control-plane behavior before the EFS equivalent moves closer to Azure parity. It also records the current Azure NetApp Files boundary: NetApp volume paths must not silently succeed until NetApp account and capacity-pool parents are modeled. It does not replace live Azure capture for reading or writing files, SMB/NFS protocol behavior, Shared Key signature validation, identity-based mount, snapshots, leases, backup/restore, quota enforcement, Azure NetApp Files lifecycle, RBAC, private link, throttling, or exact Azure service runtime behavior.

Executable check:

```bash
npm run e2e:azure-files-parity
```

Use the fast loop while editing:

```bash
npm run e2e:azure-files-parity -- --skip-platforms
```

## Scope

The pack verifies:

- GlobalStack Azure authentication and local subscription rejection.
- Missing `api-version` rejection.
- Resource group and storage account parent precondition handling.
- Storage account async readiness before file share creation.
- Azure Files share creation, reads, listing, deletion and reads after deletion. PATCH changes quota and access tier while preserving the protocol.
- Parameter rejection for invalid file share name, invalid quota, invalid enabled protocol, and invalid access tier.
- Share metadata for local quota, protocol, and access-tier fields.
- Unsupported file share child/action routes, including snapshot, lease, and restore routes, fail closed with `GlobalStackResourceTypeNotEmulated`.
- Azure NetApp volume create/list remains an explicit parent gap until NetApp parent resources are modeled.
- Unsupported Azure NetApp volume child routes fail closed.
- ARM template deployment can create a storage account and file share.
- The platform runner matrix still deploys native IaC through the GlobalStack provider route.

## Claim Boundary

Deployed shares support [FileREST](../services/README.md#azure-files). The parity pack covers ARM. The in-memory router tests cover file operations, authentication, limits and snapshot restore. The process test exercises a deployed share over HTTP. The isolated CLI runner checks that a downloaded file matches the upload.

Passing this pack means GlobalStack handles the listed Azure Files share control-plane lifecycle, local parameter rejection cases, unsupported route boundaries, explicit Azure NetApp gap behavior, ARM-template deployment path, and representative platform deployment paths correctly in the local emulator. It does not mean Azure Files is `cloudValidated` for SMB/NFS protocol behavior, Shared Key signature validation, identity-based mount, snapshots, leases, backup/restore, quota enforcement, Azure NetApp Files lifecycle, RBAC, private link, throttling, or exact Azure service runtime behavior.
