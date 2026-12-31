# Azure Virtual Network Parity Pack

This pack is the local acceptance suite for Azure Virtual Network, subnet, Private Endpoint, and Private DNS zone control-plane behavior before the Virtual Network capability moves closer to Azure parity. It does not replace live Azure capture for packet routing, NSG evaluation, NAT, route tables, service endpoints, private endpoint approval workflows, DNS resolution, record sets, VNet links, throttling, RBAC, or exact Azure Network data-plane behavior.

## What It Tests

Run:

```bash
npm run e2e:virtual-network-parity
```

The command writes:

- `dist/e2e/azure-virtual-network-parity/results.json`
- `dist/e2e/azure-virtual-network-parity/report.md`

By default it runs two layers:

| Layer | Scope | Required Result |
|---|---|---|
| Azure Virtual Network control-plane matrix | Auth rejection, malformed/wrong token rejection, subscription mismatch, missing `api-version`, missing resource group, VNet lifecycle, subnet lifecycle, Private Endpoint lifecycle, Private DNS zone async lifecycle, parameter rejection, unsupported Network child/action routes, ARM-template deployment, and post-delete behavior. | Every enumerated positive and negative case passes with Azure-shaped status and error expectations. |
| Platform runner matrix | Terraform, OpenTofu, Pulumi TypeScript, Pulumi Python, Pulumi YAML, Ansible, Azure CLI REST, Bicep, and ARM JSON deploy through the GlobalStack provider path. | Every platform reaches `destroy` with `PASS` and a `Succeeded` ARM deployment response. |

Use `npm run e2e:virtual-network-parity -- --skip-platforms` only for tight local debugging. `npm run validate` requires the platform matrix.

## Current Local Coverage

The Azure Virtual Network matrix covers these deployment states:

- ARM requests without a bearer token, with malformed bearer syntax, with the wrong token, or scoped to the wrong subscription are rejected.
- VNet, Private Endpoint, and Private DNS zone create without `api-version` or without an existing resource group fail before state is persisted.
- Empty resource collections return `200` with an empty `value` array before create.
- Deleting missing VNet, Private Endpoint, and Private DNS zone resources returns `204`, matching the local captured delete-not-found policy.
- Empty bodies and invalid locations fail.
- Virtual networks and subnets accept IPv6 alone. IPv6 subnet prefixes must be /64. An interface that needs IPv4 requires an IPv4 subnet prefix.
- A virtual network PUT that removes a subnet used by a network interface returns `400 InUseSubnetCannotBeDeleted` and leaves the network unchanged. A new deployment accepts the request with `201` and then fails with `DeploymentFailed` and the same detail.
- Private Endpoints reject missing private link connections, missing subnet IDs, missing private link service IDs, and missing group IDs.
- A Private Endpoint is refused when its subnet or target resource does not exist, or when a group ID is not one of the known names for storage accounts. Whether that account offers the group, such as a secondary one, is not checked. A Private DNS zone link or zone group is refused when its virtual network or zone does not exist. In a deployment the step fails and the record becomes `Failed`. The error codes and messages are not captured from Azure for these types. Covered by `packages/conformance/src/private-link-references.test.mjs`. A target of a type that GlobalStack does not emulate, or one named by alias, is not checked.
- A Private DNS zone link keeps the virtual network it was created with. A deployment that names another one fails that step with `Conflict` and the error `BadRequest`, "Virtual network associated with the link cannot be changed.", and the link stays as it was. The deployment's own error detail is `ResourceDeploymentFailure` for the link. This is recorded from Azure. An accepted direct `PUT` returns `202` with `{}`, and its operation fails with `BadRequest` if the network changes. `Retry-After` is 1 second for a link write or deletion, where Azure asks for 30, so that local clients do not wait. To link another network, delete the link and create it again. Tags can change, as recorded from Azure; `registrationEnabled` can too, which is not recorded.
- A Private DNS zone that still has a virtual network link cannot be deleted. [Microsoft's reference](https://learn.microsoft.com/rest/api/dns/privatedns/private-zones/delete) documents the rule. The status `409`, the code `CannotDeleteResource` and the message were recorded from Azure once, for a zone with one link. Delete the links first, or delete the resource group, which removes both.
- The connection of a Private Endpoint is `Approved` when it is automatic and its target is in this subscription, and `Pending` when it is in `manualPrivateLinkServiceConnections`. With caller authorization on, an automatic connection needs `privateEndpointConnectionsApproval/action` on the target and is otherwise refused with `LinkedAuthorizationFailed`. An automatic connection to an alias is `Pending`, because GlobalStack cannot tell who may approve it. So is one to another subscription when the caller is the owner of this one, or when caller authorization is off; for other callers their permission on the target decides, as above. A state in the request is ignored. An unchanged connection keeps its state and needs no new approval; what Azure does there is not verified. The target lists its connections in `privateEndpointConnections` until the endpoint is deleted. Approving, rejecting or deleting a connection on the target is not implemented and answers `501`. A target that is deleted and created again under the same name lists the connection as before; what Azure does there is not verified. In a state file saved by an earlier version a connection has no state until its endpoint is written again. Lists of connections and inline subnets in such a file are dropped when it is loaded. The states and the shape of the list follow the Azure documentation. The refusal is documented by Azure for shared private links only, and the names of the connections on the target are not captured. Covered by `packages/conformance/src/private-endpoint-connections.test.mjs`.
- A subnet has no `location`, inline or on its own, as captured from Azure. A VNet lists every subnet inline, also one created on its own. That list after a separate creation is not captured, and the empty list of a VNet without subnets follows the Azure documentation.
- Azure Policy sees both lists as they are shown. So a policy that denies VNets with subnets also refuses a VNet whose subnets were created on their own when it is written back as it was read, one that denies a storage account without a connection lets an account with one be changed, and an audit of `location` in mode `All` reports subnets, which have none. None of this is verified against the policy engine of Azure.
- Private DNS zones reject invalid zone names and use an async create/readiness flow locally.
- VNet create, get, update, list, delete, post-delete get, and delete-after-delete behavior are covered.
- Subnet create, get, list, delete, and post-delete get behavior are covered.
- Private Endpoint create, get, update, list, delete, and post-delete get behavior are covered.
- Private DNS zone create, operation status, get, list, delete, and post-delete get behavior are covered.
- Unsupported Network routes such as VNet peerings, Private Endpoint DNS zone groups, and Private DNS record sets fail closed instead of returning invented success.
- An ARM-template deployment can create the network resources through the GlobalStack ARM deployment endpoint.

## Claim Boundary

Passing this pack means GlobalStack handles the listed Azure Network control-plane lifecycle, local parameter rejection cases, unsupported Network route boundaries, async Private DNS zone readiness, and representative platform deployment paths correctly in the local emulator. It does not mean Azure networking is `cloudValidated` for packet routing, NSGs, NAT, route tables, service endpoints, Private Endpoint approval workflows, DNS resolution, record sets, VNet links, throttling, RBAC, or exact Azure Network data-plane behavior.

Promote behavior from this pack into a stronger claim only when there is cleanup-verified Azure evidence, official documentation-backed behavior with tests and a caveat, or an explicit out-of-scope declaration.
