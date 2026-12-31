import { networkOriginOf, privateLinkPath } from './private-link-access.mjs';
import { createWorkloadTokenVerifier } from './workload-token-auth.mjs';

export const keyVaultSecretsUserRole = '4633458b-17de-408a-b874-0445c86b69e6'; // gitleaks:allow Public Azure built-in role ID.
export const keyVaultSecretsOfficerRole = 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7'; // gitleaks:allow Public Azure built-in role ID.
// Key Vault Certificate User holds the same secret data actions as Secrets User: getSecret and readMetadata.
export const keyVaultCertificateUserRole = 'db79e9a7-68ee-4b58-9aeb-b90e7c24fcba'; // gitleaks:allow Public Azure built-in role ID.
const lower = value => String(value ?? '').toLowerCase();
const error = (status, code, message) => ({ status, code, message });

export function keyVaultTokenAuthorizer({ store, trusts = [] } = {}) {
  const verify = createWorkloadTokenVerifier({ trusts, audiences: ['https://vault.azure.net', 'https://vault.azure.net/'] });
  return async ({ req, url, vault }) => {
    const id = `/subscriptions/${vault.subscriptionId}/resourceGroups/${vault.resourceGroupName}/providers/Microsoft.KeyVault/vaults/${vault.vaultName}`;
    const resource = store?.resources.get(lower(id));
    const principal = await verify({ authorization: req.headers.authorization, subscription: vault.subscriptionId, tenantId: resource?.properties?.tenantId });
    if (store?.resources.get(lower(id)) !== resource) return error(403, 'Forbidden', 'The vault changed during authorization.');
    if (!principal) return error(401, 'Unauthorized', 'The workload token could not be authenticated.');
    if (!resource || resource.properties?.enableRbacAuthorization !== true) {
      return error(501, 'NotImplemented', 'Workload tokens require an explicitly configured RBAC vault.');
    }
    const restricted = lower(resource.properties.publicNetworkAccess) === 'disabled' || lower(resource.properties.networkAcls?.defaultAction) === 'deny';
    if (restricted && !privateLinkPath(store, { callerResourceId: networkOriginOf(req), targetResourceId: resource.id, groupId: 'vault',
      hostname: `${lower(vault.vaultName)}.vault.azure.net` }).private) {
      if (lower(resource.properties.publicNetworkAccess) !== 'disabled') {
        return error(501, 'NotImplemented', 'Key Vault IP and virtual network rules are not implemented.');
      }
      return { ...error(403, 'Forbidden', 'Public network access is disabled and request is not from a trusted service nor via an approved private link.'), innerCode: 'ForbiddenByConnection' };
    }
    // Map only operations supported by the secret router. A secret-scoped
    // assignment cannot authorize a vault-wide metadata listing.
    const match = /^\/secrets(?:\/([a-z0-9-]{1,127})(?:\/([a-f0-9]{32}|versions))?)?\/?$/i.exec(url.pathname);
    const name = match?.[1], action = match?.[2];
    const metadataRead = req.method === 'GET' && (!name || lower(action) === 'versions');
    const valueRead = req.method === 'GET' && !!name && lower(action) !== 'versions';
    const mutation = (['PUT', 'DELETE', 'PATCH'].includes(req.method) && !!name && !action)
      || (req.method === 'PATCH' && !!name && /^[a-f0-9]{32}$/i.test(action));
    if (!match || !(metadataRead || valueRead || mutation)) {
      return error(501, 'NotImplemented', 'This Key Vault operation is not implemented for workload tokens.');
    }
    const target = lower(name ? `${id}/secrets/${name}` : id);
    for (const assignment of store.resources.values()) {
      if (lower(assignment.type) !== 'microsoft.authorization/roleassignments') continue;
      const properties = assignment.properties ?? {}, scope = lower(properties.scope);
      const role = /^\/subscriptions\/([^/]+)\/providers\/Microsoft.Authorization\/roleDefinitions\/([^/]+)$/i.exec(properties.roleDefinitionId ?? '');
      if (!scope || !(scope === target || target.startsWith(`${scope}/`)) || lower(properties.principalId) !== principal
        || properties.condition || properties.conditionVersion || lower(role?.[1]) !== lower(vault.subscriptionId)) continue;
      const roleId = lower(role?.[2]);
      if (roleId === keyVaultSecretsOfficerRole || ([keyVaultSecretsUserRole, keyVaultCertificateUserRole].includes(roleId) && !mutation)) return null;
    }
    return error(403, 'Forbidden', 'The workload does not have a supported role permitting this secret operation.');
  };
}
