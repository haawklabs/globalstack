import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';
import { capturedProviderValidation } from '../../azure-control-plane/src/provider-validation.mjs';

const type = 'Microsoft.DBforPostgreSQL/flexibleServers';
const server = { type, apiVersion: '2024-08-01', name: 'orders01', location: 'westus2',
  sku: { name: 'Standard_B1ms', tier: 'Burstable' },
  properties: { version: '16', authConfig: { activeDirectoryAuth: 'Enabled', passwordAuth: 'Disabled' } } };

function check(overrides, validationLevel = 'Provider') {
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [{ ...server, ...overrides }] };
  return validateDeployment({ subscriptionId: '00000000-0000-0000-0000-000000000000',
    deploymentName: 'check', resourceGroupName: 'apps',
    body: { properties: { mode: 'Incremental', template, validationLevel } } });
}

test('PostgreSQL preflight defers version, SKU and login checks to the write', () => {
  for (const overrides of [{ properties: { ...server.properties, version: 'unknown' } },
    { sku: undefined }, { properties: { version: '16' } }]) {
    assert.equal(check(overrides).status, 200);
    const result = capturedProviderValidation({ method: 'PUT', resourceType: type,
      providerRoute: { typePath: 'flexibleServers/orders01' }, body: { ...server, ...overrides } });
    assert.equal(result.status, 400);
  }
  assert.equal(check({ apiVersion: '2022-12-01', sku: undefined }).status, 400);
  assert.equal(check({ type: type + '/administrators', name: 'orders01/bad' }).status, 400);
});

test('PostgreSQL validates region and identity flags before server creation', () => {
  assert.equal(check({ type: type.toLowerCase(), location: 'badregion' }).body.error.code, 'LocationNotAvailableForResourceType');
  assert.equal(check({ location: 'West US 2' }).status, 200);
  assert.equal(check({ location: undefined }).status, 200);
  assert.equal(check({ identity: { type: 8 } }).body.error.code, 'CannotSetResourceIdentity');
  for (const level of ['Template', 'ProviderNoRbac', 'Provider']) {
    assert.equal(check({ identity: { type: 'Other' } }, level).body.error.code, 'InvalidTemplate');
  }
});

test('PostgreSQL preflight accepts deferred expressions and rejects malformed locations', () => {
  const runtime = "[reference(resourceId('Microsoft.DBforPostgreSQL/flexibleServers', 'source'), '2024-08-01', 'Full').identity.type]";
  assert.equal(check({ identity: { type: runtime } }).status, 200);
  assert.equal(check({ identity: { type: 'UserAssigned, SystemAssigned' } }).status, 200);
  assert.equal(check({ location: 'westus2!' }).body.error.code, 'InvalidResourceLocation');
});
