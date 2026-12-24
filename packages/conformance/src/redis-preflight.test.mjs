import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';

function check(overrides, validationLevel = 'Provider') {
  const cluster = { type: 'Microsoft.Cache/redisEnterprise', apiVersion: '2025-04-01',
    location: 'westus2', name: 'orders', sku: { name: 'Balanced_B0' }, properties: {}, ...overrides };
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [cluster] };
  const result = validateDeployment({ subscriptionId: '00000000-0000-0000-0000-000000000000',
    deploymentName: 'check', resourceGroupName: 'apps',
    body: { properties: { mode: 'Incremental', template, validationLevel } } });
  if (result.status === 200) return 'Succeeded';
  assert.equal(result.status, 400);
  const { error } = result.body;
  if (error.code === 'InvalidTemplate') return error.code;
  assert.equal(error.code, 'InvalidTemplateDeployment');
  return error.details[0].code;
}

test('Managed Redis preflight distinguishes unknown SKUs from unsupported capacity', () => {
  for (const name of ['Balanced_B0', 'MemoryOptimized_M10', 'ComputeOptimized_X3', 'FlashOptimized_A250']) {
    assert.equal(check({ sku: { name } }), 'Succeeded');
  }
  for (const sku of [undefined, {}, { name: 'balanced_b0' }, { name: 'Balanced_B999' }]) {
    assert.equal(check({ sku }), 'InvalidRequestBody');
  }
  assert.equal(check({ sku: { name: 'Balanced_B0', capacity: 0 } }), 'BadRequest');
  assert.equal(check({ type: 'microsoft.cache/RedisEnterprise', zones: [] }), 'BadRequest');
  assert.equal(check({ zones: ['1'] }, 'Template'), 'Succeeded');
});

test('Managed Redis preflight checks cluster names, TLS, networking and identity', () => {
  assert.equal(check({ name: 'A-b', properties: { minimumTlsVersion: '1.2' } }), 'Succeeded');
  assert.equal(check({ name: 'a--b' }), 'InvalidResourceName');
  assert.equal(check({ properties: { minimumTlsVersion: '1.1' } }), 'BadRequest');
  assert.equal(check({ properties: { publicNetworkAccess: 'Disabled' } }), 'BadRequest');
  assert.equal(check({ identity: { type: 'Other' } }), 'InvalidTemplate');
});

test('Redis name limits and retirement checks apply during provider validation', () => {
  assert.equal(check({ location: undefined }), 'Succeeded');
  assert.equal(check({ name: 'a'.repeat(55) }), 'Succeeded');
  assert.equal(check({ name: 'a'.repeat(56) }), 'InvalidResourceName');
  assert.equal(check({ sku: { name: 'Enterprise_E10' } }), 'BadRequest');
  assert.equal(check({ sku: { name: 'Enterprise_E400' } }), 'Succeeded');
  assert.equal(check({ identity: { type: 'UserAssigned' } }), 'ManagedIdentityException');
  const runtime = "[reference(resourceId('Microsoft.Cache/redisEnterprise', 'source'), '2025-04-01').minimumTlsVersion]";
  assert.equal(check({ properties: { minimumTlsVersion: runtime } }), 'Succeeded');
  assert.equal(check({ apiVersion: '2024-02-01', sku: undefined }), 'Succeeded');
});

test('Redis preflight separates ARM identity flags from provider checks', () => {
  for (const type of ['UserAssigned, SystemAssigned', 'SystemAssigned, UserAssigned', 3]) {
    assert.equal(check({ identity: { type } }), 'ManagedIdentityException');
    assert.equal(check({ identity: { type } }, 'Template'), 'Succeeded');
  }
  assert.equal(check({ identity: { type: 'Other' } }, 'Template'), 'InvalidTemplate');
  assert.equal(check({ identity: { type: 0 } }), 'BadRequest');
});

test('Redis preflight allows valid user-assigned identities and existing Enterprise updates', () => {
  assert.equal(check({ name: '-orders' }), 'InvalidResourceName');
  assert.equal(check({ name: 'orders-' }), 'InvalidResourceName');
  assert.equal(check({
    identity: {
      type: 'UserAssigned',
      userAssignedIdentities: { '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/apps/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id1': {} },
    },
  }), 'Succeeded');
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [{ type: 'Microsoft.Cache/redisEnterprise', apiVersion: '2025-04-01',
      location: 'westus2', name: 'orders', sku: { name: 'Enterprise_E10' }, properties: {} }] };
  const updated = validateDeployment({ subscriptionId: '00000000-0000-0000-0000-000000000000',
    deploymentName: 'check', resourceGroupName: 'apps', resourceExists: () => true,
    body: { properties: { mode: 'Incremental', template, validationLevel: 'Provider' } } });
  assert.equal(updated.status, 200);
});
