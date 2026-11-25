import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostKeyVaultSetting, resolveNativeKeyVaultEndpoints, keyVaultHostMasterKeys } from '../../azure-data-plane/src/native-key-vault-endpoints.mjs';

const subscriptionId = '11111111-1111-4111-8111-111111111111';
const resourceId = `/subscriptions/${subscriptionId}/resourceGroups/fixture/providers/Microsoft.KeyVault/vaults/pilot-vault`;
function fixture() {
  const vault = { subscriptionId, resourceGroupName: 'fixture', vaultName: 'pilot-vault', secrets: new Map() };
  const router = { workloadAuthorization: async () => null, vaults: new Map([['pilot-vault', vault]]) };
  const store = { resources: new Map([[resourceId.toLowerCase(), { type: 'Microsoft.KeyVault/vaults', properties: { enableRbacAuthorization: true } }]]) };
  const settings = { AzureWebJobsSecretStorageType: 'keyvault', [hostKeyVaultSetting]: 'https://pilot-vault.vault.azure.net/' };
  return { vault, router, store, settings, subscriptionId };
}

test('host secret transport requires a deployed RBAC vault and verified token surface', () => {
  const f = fixture();
  assert.deepEqual(resolveNativeKeyVaultEndpoints(f), [{ setting: hostKeyVaultSetting,
    hostname: 'pilot-vault.vault.azure.net', resourceId, vaultName: 'pilot-vault' }]);
  assert.deepEqual(resolveNativeKeyVaultEndpoints({ settings: {} }), []);
  for (const uri of ['http://pilot-vault.vault.azure.net/', 'https://pilot-vault.vault.azure.net:8443/',
    'https://pilot-vault.vault.azure.net/path', 'https://pilot-vault.vault.azure.net/?token=x',
    'https://user@pilot-vault.vault.azure.net/', 'https://pilot-vault.vault.azure.net.evil.test/',
    'https://unknown-vault.vault.azure.net/', 'https://bad--vault.vault.azure.net/']) {
    assert.throws(() => resolveNativeKeyVaultEndpoints({ ...f, settings: { ...f.settings, [hostKeyVaultSetting]: uri } }));
  }
  assert.throws(() => resolveNativeKeyVaultEndpoints({ ...f, router: { ...f.router, workloadAuthorization: null } }));
  f.vault.subscriptionId = '22222222-2222-4222-8222-222222222222';
  assert.throws(() => resolveNativeKeyVaultEndpoints(f));
  f.vault.subscriptionId = subscriptionId;
  f.store.resources.get(resourceId.toLowerCase()).properties.enableRbacAuthorization = false;
  assert.throws(() => resolveNativeKeyVaultEndpoints(f));
  f.store.resources.clear();
  assert.throws(() => resolveNativeKeyVaultEndpoints(f));
});

test('host readiness observes only the canonical enabled key from the selected vault', () => {
  const f = fixture(), endpoint = resolveNativeKeyVaultEndpoints(f)[0];
  const observe = () => keyVaultHostMasterKeys({ router: f.router, endpoint });
  assert.deepEqual(observe(), []);
  f.vault.secrets.set('host--masterkey--other', { value: 'syntheticOtherKey123456789' });
  assert.deepEqual(observe(), []);
  const secret = { value: 'syntheticMasterKey123456789', attributes: { enabled: true } };
  f.vault.secrets.set('host--masterkey--master', secret);
  assert.deepEqual(observe(), [secret.value]);
  secret.attributes.enabled = false;
  assert.deepEqual(observe(), []);
  secret.attributes.enabled = true;
  for (const value of ['', 'short', 'line\nbreak123456789', 1234567890123456]) {
    secret.value = value; assert.deepEqual(observe(), []);
  }
  secret.value = 'syntheticMasterKey123456789';
  f.vault.resourceGroupName = 'different-group';
  assert.deepEqual(observe(), []);
  f.router.vaults.clear();
  assert.deepEqual(observe(), []);
});

test('application secret endpoints require explicit platform selection and deployed vaults', () => {
  const f = fixture();
  const settings = { KEY_VAULT_ENDPOINT: f.settings[hostKeyVaultSetting] };
  assert.deepEqual(resolveNativeKeyVaultEndpoints({ settings }), []);
  const selected = resolveNativeKeyVaultEndpoints({ ...f, settings, names: ['KEY_VAULT_ENDPOINT'] });
  assert.deepEqual(selected.map(item => item.setting), ['KEY_VAULT_ENDPOINT']);
  assert.equal(selected[0].resourceId, resourceId);
  assert.throws(() => resolveNativeKeyVaultEndpoints({ ...f, settings: { KEY_VAULT_ENDPOINT: 'https://unknown.vault.azure.net/' }, names: ['KEY_VAULT_ENDPOINT'] }));
  const together = resolveNativeKeyVaultEndpoints({ ...f, settings: { ...f.settings, ...settings }, names: ['KEY_VAULT_ENDPOINT', hostKeyVaultSetting] });
  assert.deepEqual(together.map(item => item.setting), [hostKeyVaultSetting, 'KEY_VAULT_ENDPOINT']);
});
