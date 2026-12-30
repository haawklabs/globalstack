import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';
import { capturedProviderValidation } from '../../azure-control-plane/src/provider-validation.mjs';

const vault = 'Microsoft.KeyVault/vaults';
const hsm = 'Microsoft.KeyVault/managedHSMs';
const admin = '00000000-0000-4000-8000-000000000001';

function check(type, properties = {}, overrides = {}, validationLevel = 'Provider') {
  const resource = { type, apiVersion: '2024-11-01', name: 'orders', location: 'westus2',
    sku: { family: 'B', name: 'Standard_B1' },
    properties: { tenantId: '[subscription().tenantId]', initialAdminObjectIds: [admin], ...properties }, ...overrides };
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [resource] };
  const result = validateDeployment({ subscriptionId: '00000000-0000-0000-0000-000000000000',
    deploymentName: 'check', resourceGroupName: 'apps',
    body: { properties: { mode: 'Incremental', template, validationLevel } } });
  if (result.status === 200) return 'Succeeded';
  const { error } = result.body;
  return error.code === 'InvalidTemplateDeployment' ? error.details[0].code : error.code;
}

test('vault preflight defers purge protection constraints to PUT', () => {
  const properties = { enablePurgeProtection: false, sku: { name: 'standard', family: 'A' }, tenantId: admin };
  assert.equal(check(vault, properties), 'Succeeded');
  assert.equal(check(vault, properties, { apiVersion: '2023-07-01' }), 'BadRequest');
  const result = capturedProviderValidation({ method: 'PUT', resourceType: vault,
    providerRoute: { typePath: 'vaults/orders' }, body: { location: 'westus2', properties } });
  assert.equal(result.body.error.code, 'BadRequest');
});

test('vault and HSM preflight differ on names and user-assigned identities', () => {
  const identity = { type: 'UserAssigned' };
  assert.equal(check(vault, {}, { identity }), 'CannotSetResourceIdentity');
  assert.equal(check(hsm, {}, { identity }), 'Succeeded');
  assert.equal(check(hsm, {}, { identity: { type: 'SystemAssigned' } }), 'CannotSetResourceIdentity');
  assert.equal(check(vault, {}, { name: 'bad--name' }), 'Succeeded');
  assert.equal(check(hsm.toLowerCase(), {}, { name: 'bad--name' }), 'ManagedHsmNameNotValid');
  assert.equal(check(hsm, {}, { location: 'global' }), 'LocationNotAvailableForResourceType');
});

test('HSM preflight checks retention, SKU, administrators and networking', () => {
  for (const days of [7, 90]) assert.equal(check(hsm, { softDeleteRetentionInDays: days }), 'Succeeded');
  for (const properties of [{ softDeleteRetentionInDays: 6 }, { softDeleteRetentionInDays: 91 },
    { tenantId: null }, { initialAdminObjectIds: [] }, { initialAdminObjectIds: [admin, 'bad'] },
    { networkAcls: { defaultAction: 'bad' } }, { publicNetworkAccess: 'bad' }]) {
    assert.equal(check(hsm, properties), 'BadRequest');
  }
  assert.equal(check(hsm, {}, { sku: undefined }), 'BadRequest');
  assert.equal(check(hsm, {}, { sku: undefined }, 'Template'), 'Succeeded');
});

test('HSM preflight distinguishes high-capacity registration from invalid SKUs', () => {
  assert.equal(check(hsm, {}, { sku: { name: 'standard_b1', family: 'b' } }), 'Succeeded');
  for (const [name, family] of [['Custom_B32', 'B'], ['Custom_C42', 'C']]) {
    assert.equal(check(hsm, {}, { sku: { name, family } }), 'GlobalStackValidationNotImplemented');
    assert.equal(check(hsm, {}, { sku: { name, family: 'A' } }), 'BadRequest');
  }
});

test('HSM preflight defers runtime values without skipping independent validation', () => {
  const value = "[reference(resourceId('Microsoft.KeyVault/managedHSMs', 'source'), '2024-11-01').value]";
  const overrides = { sku: { name: value, family: 'B' } };
  assert.equal(check(hsm, { initialAdminObjectIds: [value] }, overrides), 'Succeeded');
  assert.equal(check(hsm, { initialAdminObjectIds: [value, 'bad'] }, overrides), 'BadRequest');
  assert.equal(check(hsm, { networkAcls: { bypass: value, defaultAction: 'bad' } }, overrides), 'BadRequest');
});

test('HSM preflight rejects IP rule objects even with public access disabled', () => {
  for (const publicNetworkAccess of ['Enabled', 'Disabled']) {
    const networkAcls = { defaultAction: 'Deny', bypass: 'None', ipRules: [] };
    assert.equal(check(hsm, { publicNetworkAccess, networkAcls }), 'Succeeded');
    networkAcls.ipRules.push({ value: '192.0.2.1' });
    assert.equal(check(hsm, { publicNetworkAccess, networkAcls }), 'BadRequest');
  }
});

test('vault and HSM preflight reject trailing name characters at Template level and zero-GUID admins', () => {
  const runtime = "[reference(resourceId('Microsoft.KeyVault/managedHSMs', 'source'), '2024-11-01', 'Full').identity.type]";
  assert.equal(check(hsm, {}, { identity: { type: runtime } }), 'Succeeded');
  assert.equal(check(hsm, { initialAdminObjectIds: ['00000000-0000-0000-0000-000000000000'] }), 'BadRequest');
  for (const type of [vault, hsm]) {
    assert.equal(check(type, {}, { name: 'orders.' }, 'Template'), 'InvalidResourceNameTrailingCharacters');
  }
});

test('secret dates must be whole seconds on management writes', () => {
  const result = capturedProviderValidation({ method: 'PUT', resourceType: vault + '/secrets',
    providerRoute: { typePath: 'vaults/orders/secrets/example' },
    body: { properties: { value: 'example', attributes: { exp: '1' } } } });
  assert.equal(result.body.error.code, 'BadParameter');
});
