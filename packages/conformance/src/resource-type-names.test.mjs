import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capabilityForResourceType, resourceTypeNames, storedChildResourceTypes, supportedCapabilities } from '../../core/src/azure-tier1-capabilities.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { canonicalProviderRoute, canonicalResourceId, canonicalResourceType } from '../../core/src/resource-type-names.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';

test('every listed type has one spelling and resolves to it from any case', () => {
  assert.equal(new Set(resourceTypeNames.map(type => type.toLowerCase())).size, resourceTypeNames.length);
  const namespaces = new Map();
  for (const type of resourceTypeNames) {
    const namespace = type.split('/')[0];
    assert.equal(namespaces.get(namespace.toLowerCase()) ?? namespace, namespace, `namespace of ${type}`);
    namespaces.set(namespace.toLowerCase(), namespace);
    for (const sent of [type, type.toLowerCase(), type.toUpperCase()]) assert.deepEqual(canonicalResourceType(sent), { type, known: 'exact' }, sent);
  }
  for (const capability of supportedCapabilities) for (const type of capability.resourceTypes) assert.ok(resourceTypeNames.includes(type), type);
  for (const type of storedChildResourceTypes) assert.equal(canonicalResourceType(type).known, 'exact', type);
});

test('the children the store creates with a parent are listed', () => {
  const store = new ResourceStore();
  const put = (providerNamespace, typePath) => store.putResource({ subscriptionId: store.subscriptionId, resourceGroupName: 'rg', providerNamespace, typePath,
    capability: capabilityForResourceType(`${providerNamespace}/${typePath.split('/').filter((_, index) => index % 2 === 0).join('/')}`), body: { location: 'eastus', sku: { name: 'Standard' }, properties: {} } });
  put('Microsoft.ServiceBus', 'namespaces/sb-names');
  put('Microsoft.EventHub', 'namespaces/eh-names');
  put('Microsoft.EventHub', 'namespaces/eh-names/eventhubs/hub');
  const types = [...new Set([...store.resources.values()].map(resource => resource.type))];
  assert.ok(types.length > 3, types.join(', '));
  for (const type of types) assert.equal(canonicalResourceType(type).known, 'exact', type);
});

test('an unlisted type keeps what was sent after its known part', () => {
  assert.deepEqual(canonicalResourceType('microsoft.storage/STORAGEACCOUNTS/Oddities'), { type: 'Microsoft.Storage/storageAccounts/Oddities', known: 'prefix' });
  assert.deepEqual(canonicalResourceType('MICROSOFT.STORAGE/Oddities'), { type: 'Microsoft.Storage/Oddities', known: 'prefix' });
  assert.deepEqual(canonicalResourceType('microsoft.storage'), { type: 'Microsoft.Storage', known: 'prefix' });
  assert.deepEqual(canonicalResourceType('Contoso.Widgets/things'), { type: 'Contoso.Widgets/things', known: 'none' });
  assert.deepEqual(canonicalResourceType(''), { type: '', known: 'none' });
  assert.deepEqual(canonicalResourceType(undefined), { type: '', known: 'none' });
});

test('a provider route is respelled in its type words only', () => {
  const route = { subscriptionId: 's', resourceGroupName: 'RG', providerNamespace: 'microsoft.web', typePath: 'SITES/Sites/SLOTS/Config/CONFIG/Web' };
  assert.deepEqual(canonicalProviderRoute(route), { route: { ...route, providerNamespace: 'Microsoft.Web', typePath: 'sites/Sites/slots/Config/config/Web' }, known: 'exact' });
  assert.deepEqual(canonicalProviderRoute({ providerNamespace: 'MICROSOFT.KEYVAULT', typePath: 'VAULTS' }),
    { route: { providerNamespace: 'Microsoft.KeyVault', typePath: 'vaults' }, known: 'exact' });
  assert.deepEqual(canonicalProviderRoute({ providerNamespace: 'microsoft.keyvault', typePath: 'vaults/kv/Unknown/x' }),
    { route: { providerNamespace: 'Microsoft.KeyVault', typePath: 'vaults/kv/Unknown/x' }, known: 'prefix' });
  assert.deepEqual(canonicalProviderRoute({ providerNamespace: 'Contoso.Widgets', typePath: 'things/t' }),
    { route: { providerNamespace: 'Contoso.Widgets', typePath: 'things/t' }, known: 'none' });
  const slashed = { providerNamespace: 'microsoft.web/SITES', typePath: 'SLOTS/Stage' };
  assert.deepEqual(canonicalProviderRoute(slashed), { route: slashed, known: 'none' });
  assert.equal(canonicalProviderRoute({ providerNamespace: 'microsoft.web', typePath: 'SITES/App/' }).known, 'prefix');
  assert.deepEqual(canonicalProviderRoute({ providerNamespace: 'microsoft.storage', typePath: '' }),
    { route: { providerNamespace: 'Microsoft.Storage', typePath: '' }, known: 'prefix' });
});

test('a resource ID is respelled section by section and keeps its names', () => {
  const group = '/subscriptions/S/resourceGroups/Rg';
  for (const [sent, expected] of [
    [`${group}/providers/microsoft.keyvault/VAULTS/MyVault`, `${group}/providers/Microsoft.KeyVault/vaults/MyVault`],
    [`${group}/PROVIDERS/microsoft.storage/storageaccounts/Acct/providers/microsoft.authorization/ROLEASSIGNMENTS/Vaults`,
      `${group}/providers/Microsoft.Storage/storageAccounts/Acct/providers/Microsoft.Authorization/roleAssignments/Vaults`],
    [`${group}/providers/microsoft.eventhub/namespaces/N/eventhubs/H/consumerGroups/$Default`, `${group}/providers/Microsoft.EventHub/namespaces/N/eventhubs/H/consumergroups/$Default`],
    [`${group}/providers/contoso.unknown/Things/T`, `${group}/providers/contoso.unknown/Things/T`],
    [`${group}/providers/MICROSOFT.KEYVAULT`, `${group}/providers/Microsoft.KeyVault`],
    [`${group}/providers/MICROSOFT.KEYVAULT/`, `${group}/providers/Microsoft.KeyVault/`],
    [`${group}/providers/microsoft.keyvault/VAULTS/V/`, `${group}/providers/Microsoft.KeyVault/vaults/V/`],
    ['/subscriptions/S/resourceGroups/PROVIDERS/providers/microsoft.keyvault/VAULTS/V', '/subscriptions/S/resourceGroups/PROVIDERS/providers/Microsoft.KeyVault/vaults/V'],
    [`${group}/providers/microsoft.keyvault/VAULTS/Providers/SECRETS/x`, `${group}/providers/Microsoft.KeyVault/vaults/Providers/secrets/x`],
    [`${group}/providers/microsoft.storage/STORAGEACCOUNTS/Providers/providers/microsoft.authorization/LOCKS/L`,
      `${group}/providers/Microsoft.Storage/storageAccounts/Providers/providers/Microsoft.Authorization/locks/L`],
    [group, group],
  ]) {
    assert.equal(canonicalResourceId(sent), expected);
    assert.equal(expected.toLowerCase(), sent.toLowerCase());
    assert.equal(canonicalResourceId(expected), expected);
  }
});

test('the store writes the listed spelling whatever spelling it is given', () => {
  const store = new ResourceStore();
  store.putResourceGroup(store.subscriptionId, 'rg', { location: 'eastus' });
  const { resource } = store.putResource({ subscriptionId: store.subscriptionId, resourceGroupName: 'rg', providerNamespace: 'microsoft.keyvault', typePath: 'VAULTS/MyVault',
    apiVersion: '2023-07-01', capability: capabilityForResourceType('Microsoft.KeyVault/vaults'), body: { location: 'eastus', properties: {} } });
  assert.equal(resource.type, 'Microsoft.KeyVault/vaults');
  assert.ok(resource.id.endsWith('/providers/Microsoft.KeyVault/vaults/MyVault'), resource.id);
  assert.equal(store.resources.get(resource.id.toLowerCase()).type, 'Microsoft.KeyVault/vaults');
});

test('a restored state is read with the listed spelling', () => {
  const source = new ResourceStore();
  source.putResourceGroup(source.subscriptionId, 'rg', { location: 'eastus' });
  const { resource: saved } = source.putResource({ subscriptionId: source.subscriptionId, resourceGroupName: 'rg', providerNamespace: 'Microsoft.KeyVault', typePath: 'vaults/MyVault',
    apiVersion: '2023-07-01', capability: capabilityForResourceType('Microsoft.KeyVault/vaults'), body: { location: 'eastus', properties: {} } });
  const document = structuredClone(serializeState(source));
  const record = document.resources.find(({ key }) => key === saved.id.toLowerCase()).value;
  record.type = 'microsoft.keyvault/VAULTS';
  record.id = record.id.replace('Microsoft.KeyVault/vaults', 'microsoft.keyvault/VAULTS');

  const target = new ResourceStore();
  restoreState(target, document);
  const restored = target.resources.get(saved.id.toLowerCase());
  assert.equal(restored.type, 'Microsoft.KeyVault/vaults');
  assert.equal(restored.id, saved.id);
  assert.equal(record.type, 'microsoft.keyvault/VAULTS');
  for (const [key, value] of target.resources) assert.equal(value.id.toLowerCase(), key);
  assert.deepEqual(serializeState(target).resources.map(({ key }) => key).sort(), document.resources.map(({ key }) => key).sort());
});
