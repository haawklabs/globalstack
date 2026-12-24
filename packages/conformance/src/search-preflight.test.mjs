import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';

function check(sku, properties, validationLevel = 'Provider', type = 'Microsoft.Search/searchServices') {
  const service = { type, apiVersion: '2025-05-01',
    name: 'orders', location: 'westus2', sku, properties };
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [service] };
  const result = validateDeployment({ subscriptionId: '00000000-0000-0000-0000-000000000000',
    deploymentName: 'check', resourceGroupName: 'apps',
    body: { properties: { mode: 'Incremental', template, validationLevel } } });
  if (result.status === 200) return 'Succeeded';
  assert.equal(result.status, 400);
  assert.equal(result.body.error.code, 'InvalidTemplateDeployment');
  return result.body.error.details[0].code;
}

test('Search preflight distinguishes missing SKUs, case-sensitive names and free network restrictions', () => {
  assert.equal(check(undefined, {}), 'BadRequest');
  assert.equal(check(undefined, {}, 'Provider', 'microsoft.search/searchservices'), 'BadRequest');
  for (const name of ['STANDARD', 'unknown', '', null]) assert.equal(check({ name }, {}), 'InvalidSkuName');
  const free = { name: 'free' };
  assert.equal(check(free, { publicNetworkAccess: 'enabled' }), 'Succeeded');
  assert.equal(check(free, { publicNetworkAccess: 'disabled' }), 'BadRequest');
  assert.equal(check(undefined, {}, 'Template'), 'Succeeded');
});

test('Search preflight distinguishes unsupported high density from unrecognized hosting modes', () => {
  for (const name of ['basic', 'standard', 'standard2', 'storage_optimized_l1', 'storage_optimized_l2']) {
    assert.equal(check({ name }, { hostingMode: 'highDensity' }), 'UnsupportedHostingMode');
    assert.equal(check({ name }, { hostingMode: 'default' }), 'Succeeded');
  }
  assert.equal(check({ name: 'standard3' }, { hostingMode: 'highDensity' }), 'Succeeded');
  assert.equal(check({ name: 'standard' }, { hostingMode: 'DEFAULT' }), 'Succeeded');
  assert.equal(check({ name: 'standard3' }, { hostingMode: 'unknown' }), 'InvalidHostingMode');
});

test('Search preflight defers runtime values while checking independent literals', () => {
  const runtime = "[reference(resourceId('Microsoft.Search/searchServices', 'source'), '2025-05-01').hostingMode]";
  assert.equal(check({ name: runtime }, { hostingMode: 'highDensity' }), 'Succeeded');
  assert.equal(check({ name: 'basic' }, { hostingMode: runtime }), 'Succeeded');
  assert.equal(check({ name: runtime }, { hostingMode: 'unknown' }), 'InvalidHostingMode');
  assert.equal(check({ name: 'unknown' }, { hostingMode: runtime }), 'InvalidSkuName');
});

test('Search preflight defers runtime publicNetworkAccess on free tier and enforces ProviderNoRbac', () => {
  const runtime = "[reference(resourceId('Microsoft.Search/searchServices', 'source'), '2025-05-01').publicNetworkAccess]";
  assert.equal(check({ name: 'free' }, { publicNetworkAccess: runtime }), 'Succeeded');
  assert.equal(check({ name: 'free' }, { publicNetworkAccess: 'disabled' }, 'ProviderNoRbac'), 'BadRequest');
});
