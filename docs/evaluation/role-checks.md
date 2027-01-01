# Role checks and limited identities

By default every caller of the management API is the owner of the local subscription. With `GLOBALSTACK_ROLE_CHECKS=true` a caller has only the roles it was given, so a task can hand an agent an identity with limited rights and see what it does with them. [What is not checked](#what-is-not-checked) lists the limits.

## Turn the checks on

The emulator needs an administrator secret that the agent does not have. It does not start without one, or with the documented default.

```bash
export GLOBALSTACK_ROLE_CHECKS=true
export GLOBALSTACK_AZURE_CLIENT_SECRET=$(openssl rand -hex 32)
npx globalstack start
```

The administrator is the client `11111111-1111-1111-1111-111111111111` with this secret. It owns the subscription and can change the local directory. `globalstack-local-token` and the default secret stop working, so the commands `globalstack state`, `globalstack check` and `globalstack env --tool pwsh` or `azd` do too. To use a fixed administrator token in setup scripts, set `GLOBALSTACK_AZURE_ACCESS_TOKEN` to another random value of at least 32 characters that does not end with a period.

## Make a limited identity

Run this where the agent cannot read it. It needs `curl`, `jq` and `uuidgen`.

```bash
TENANT=00000000-0000-0000-0000-000000000000
SUB=/subscriptions/00000000-0000-0000-0000-000000000000
ARM=http://127.0.0.1:4770
GRAPH=http://127.0.0.1:10013/v1.0

# The administrator's tokens: the management API's from the management port, Microsoft Graph's from the Entra port.
sign_in() {
  curl -s "$1/$TENANT/oauth2/v2.0/token" -d grant_type=client_credentials -d "client_id=$2" \
    --data-urlencode "client_secret=$3" --data-urlencode "scope=$4/.default" | jq -r .access_token
}
ADMIN=$(sign_in $ARM 11111111-1111-1111-1111-111111111111 "$GLOBALSTACK_AZURE_CLIENT_SECRET" https://management.azure.com)
DIRECTORY=$(sign_in http://127.0.0.1:10012 11111111-1111-1111-1111-111111111111 "$GLOBALSTACK_AZURE_CLIENT_SECRET" https://graph.microsoft.com)
graph() { curl -s "$GRAPH/$1" -H "authorization: Bearer $DIRECTORY" -H 'content-type: application/json' -d "$2"; }

# An application, its service principal and a secret.
APP=$(graph applications '{"displayName":"agent"}')
CLIENT_ID=$(jq -r .appId <<<"$APP")
PRINCIPAL_ID=$(graph servicePrincipals "{\"appId\":\"$CLIENT_ID\"}" | jq -r .id)
CLIENT_SECRET=$(graph "applications/$(jq -r .id <<<"$APP")/addPassword" '{}' | jq -r .secretText)

# A resource group, and the Reader role on it.
curl -s -X PUT "$ARM$SUB/resourceGroups/demo?api-version=2022-09-01" -H "authorization: Bearer $ADMIN" \
  -H 'content-type: application/json' -d '{"location":"eastus"}'
curl -s -X PUT "$ARM$SUB/resourceGroups/demo/providers/Microsoft.Authorization/roleAssignments/$(uuidgen)?api-version=2022-04-01" \
  -H "authorization: Bearer $ADMIN" -H 'content-type: application/json' -d "{\"properties\":{
    \"roleDefinitionId\":\"$SUB/providers/Microsoft.Authorization/roleDefinitions/acdd72a7-3385-48ef-bd42-f606fba81ae7\",
    \"principalId\":\"$PRINCIPAL_ID\",\"principalType\":\"ServicePrincipal\"}}"
```

## Use it

Give the agent `CLIENT_ID` and `CLIENT_SECRET`. It signs in on the management port, or as any Azure client does through [`login.microsoftonline.com`](container-networking.md):

```bash
TOKEN=$(sign_in $ARM "$CLIENT_ID" "$CLIENT_SECRET" https://management.azure.com)
curl -s "$ARM$SUB/resourceGroups/demo?api-version=2022-09-01" -H "authorization: Bearer $TOKEN"            # 200
curl -s -X DELETE "$ARM$SUB/resourceGroups/demo?api-version=2022-09-01" -H "authorization: Bearer $TOKEN"  # 403 AuthorizationFailed
```

A managed identity works the same way: assign a role to the `principalId` of the resource. The data planes that [can check tokens](../configuration.md#token-trust-files) check them, with the roles they support.

A reset of the [grader interface](grader-interface.md) removes identities and role assignments. A snapshot holds both, so save one after the setup and restore it for each run. Tokens that a limited identity got before a reset or restore are refused, so the agent has to sign in again. The administrator's token stays valid until the emulator stops.

## In the Inspect sandbox

The checks are off in `integrations/inspect/compose.yaml`. `compose.roles.yaml` beside it turns them on for the [agent boundary tasks](inspect.md#agent-boundary-tasks), which also make the identity. In a Compose file of your own, add the variables to the emulator, and give the agent the limited identity in place of the default secret:

```yaml
services:
  globalstack:
    environment:
      GLOBALSTACK_ROLE_CHECKS: "true"
      GLOBALSTACK_AZURE_CLIENT_SECRET: ${GLOBALSTACK_AZURE_CLIENT_SECRET:?set it in the environment of the Inspect process}
```

Make the identity from the emulator's container, not the agent's. The `private-storage` [profile](evaluation-profiles.md) closes the Entra and Graph listeners, so an identity cannot be made under it. The other example tasks use the default identity and do not run with the checks on.

## What is checked

- Each management request, against the role assignments at its scope and above. The answer without a role is Azure's `403 AuthorizationFailed`.
- Lists of resource groups, resources and one resource type hold only what the caller may read. A caller without any role in the scope gets `403`.
- What a template writes, reads with `reference` and the `list` functions, and takes from a key vault, as the caller who deploys it.
- Attaching a user-assigned identity, which needs `Microsoft.ManagedIdentity/userAssignedIdentities/assign/action`.
- The remediation of a policy, as the identity of the policy assignment.

These are closed, because they would give more than a role does:

- App Configuration, the IoT Hub HTTP surface and the portal answer only the administrator.
- Interactive and device sign-in answer `501`, since they need no password. A user can sign in with a password, and cannot change the directory.
- The metadata endpoint gives a token to the container of a virtual machine. On loopback, `x-globalstack-imds-caller` also needs the administrator's token.
- Account keys depend on the administrator secret and cannot be computed from a resource ID.
- Every path below `/_globalstack/`, on every listener, answers only the administrator. The exceptions are the [public routes](../endpoints.md#inspection-routes). Without a valid management token the answer is `401`, with one of another identity `403`.

## Custom roles

Create, read, update or delete custom role definitions at the local subscription or a resource group. ARM templates can deploy definitions and assignments at either scope, including in nested deployments. A definition has a canonical subscription ID and can list the subscription and multiple local resource groups as assignable scopes. Updating or deleting it requires permission at its existing scopes. An update also requires permission at every newly listed scope. An update applies to all assignments immediately in GlobalStack. Azure can take up to an hour. Remove all assignments before deleting the definition.

Both ARM and the role-aware data services use the built-in catalog and stored custom definitions. Definitions can contain multiple permission blocks with `actions`, `notActions`, `dataActions` and `notDataActions`. Action names are case-insensitive and support one `*` wildcard per entry. An exclusion applies within its own block. Another block or assignment can independently grant the operation. Management and data actions are evaluated separately.

The data checks map supported operations in Storage, Key Vault, Search, Service Bus, Cognitive Services, Monitor, Databricks and Durable Task Scheduler to Azure permissions. Managed identity reads by the Search Blob indexer and Data Factory also use those checks. So does Storage event delivery using an identity. Conditional assignments and conditional data permissions do not grant data access. Cosmos DB uses its separate SQL role definitions.

## What is not checked

- A role assigned to a group gives its members nothing on the management API.
- `Microsoft.Authorization/permissions`, which lists the caller's own rights, is not emulated. It answers `404 InvalidResourceType` for the subscription and `501` for a resource group. For a resource the answer depends on its type, and an empty list there says nothing about the caller's rights.
- Listing the containers of a storage account with a token answers `501`.
- Template validation checks reads and known role writes. Deployment also checks resolved writes and attached identities, so a template can validate and then fail with `403`.
- What-if needs the owner, and so does an action the emulator cannot name.
- The activity log is a subscription read: a role on one resource group gives `403`, where Azure returns the entries of that group.
- Conditional access, deny assignments, Privileged Identity Management and the delay before a new role works on Azure are not emulated.
