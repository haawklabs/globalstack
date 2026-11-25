import assert from 'node:assert/strict';

export const hostKeyVaultSetting = 'AzureWebJobsSecretStorageKeyVaultUri';

export function resolveNativeKeyVaultEndpoints({ settings, names = [], router, store, subscriptionId }) {
  const selected = [...new Set([
    ...(settings.AzureWebJobsSecretStorageType?.toLowerCase() === 'keyvault' ? [hostKeyVaultSetting] : []),
    ...names.filter(name => settings[name] !== undefined),
  ])];
  if (!selected.length) return [];
  assert.equal(typeof router?.workloadAuthorization, 'function', 'Key Vault transport requires verified workload authentication');
  return selected.map(setting => {
    const endpoint = new URL(settings[setting]);
    assert.ok(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password
      && !endpoint.port && !endpoint.search && !endpoint.hash && endpoint.pathname === '/');
    const match = /^([a-z][a-z0-9-]{1,22}[a-z0-9])\.vault\.azure\.net$/.exec(endpoint.hostname);
    assert.ok(match && !match[1].includes('--'), 'Secret storage must name an Azure Key Vault endpoint');
    const vault = router.vaults.get(match[1]);
    assert.ok(vault && String(vault.subscriptionId).toLowerCase() === subscriptionId,
      'Secret storage must be deployed in the workload subscription');
    const resourceId = `/subscriptions/${vault.subscriptionId}/resourceGroups/${vault.resourceGroupName}/providers/Microsoft.KeyVault/vaults/${vault.vaultName}`;
    const resource = store?.resources.get(resourceId.toLowerCase());
    assert.equal(resource?.type?.toLowerCase(), 'microsoft.keyvault/vaults', 'Secret storage must resolve to a deployed vault');
    assert.equal(resource.properties?.enableRbacAuthorization, true, 'Secret storage requires an RBAC vault');
    return { setting, hostname: endpoint.hostname, resourceId, vaultName: match[1] };
  });
}

// Observe only the canonical host-generated key in the selected deployed vault.
// This private readiness path neither creates a key nor substitutes a fallback.
export function keyVaultHostMasterKeys({ router, endpoint }) {
  if (!endpoint) return [];
  const vault = router?.vaults.get(endpoint.vaultName);
  if (!vault || `/subscriptions/${vault.subscriptionId}/resourceGroups/${vault.resourceGroupName}/providers/Microsoft.KeyVault/vaults/${vault.vaultName}`.toLowerCase()
    !== endpoint.resourceId.toLowerCase()) return [];
  const secret = vault.secrets.get('host--masterkey--master');
  if (secret?.attributes?.enabled === false || typeof secret?.value !== 'string' || !/^[A-Za-z0-9_+/=-]{16,256}$/.test(secret?.value ?? '')) return [];
  return [secret.value];
}
