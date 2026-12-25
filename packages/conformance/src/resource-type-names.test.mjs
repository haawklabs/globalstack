import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capabilityForResourceType, resourceTypeNames, storedChildResourceTypes, supportedCapabilities } from '../../core/src/azure-tier1-capabilities.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { canonicalProviderRoute, canonicalResourceType } from '../../core/src/resource-type-names.mjs';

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
