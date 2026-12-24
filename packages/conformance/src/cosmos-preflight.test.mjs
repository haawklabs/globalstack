import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';
import { capturedProviderValidation } from '../../azure-control-plane/src/provider-validation.mjs';

const type = 'Microsoft.DocumentDB/databaseAccounts';
const account = { type, apiVersion: '2024-05-15', name: 'orders01', location: 'westus2',
  properties: { databaseAccountOfferType: 'Standard', locations: [{ locationName: 'westus2', failoverPriority: 0 }] } };

function check(overrides, validationLevel = 'Provider') {
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [{ ...account, ...overrides }] };
  return validateDeployment({ subscriptionId: '00000000-0000-0000-0000-000000000000',
    deploymentName: 'check', resourceGroupName: 'apps',
    body: { properties: { mode: 'Incremental', template, validationLevel } } });
}

test('Cosmos DB account preflight defers account payload checks until PUT', () => {
  for (const override of [{ kind: 'Other' }, { properties: {} },
    { properties: { ...account.properties, databaseAccountOfferType: 'Basic' } },
    { properties: { ...account.properties, locations: [] } },
    { properties: { ...account.properties, consistencyPolicy: { defaultConsistencyLevel: 'Other' } } }]) {
    assert.equal(check(override).status, 200);
    const result = capturedProviderValidation({ method: 'PUT', resourceType: type,
      providerRoute: { typePath: 'databaseAccounts/orders01' }, body: { ...account, ...override } });
    assert.equal(result.status, 400);
  }
  assert.equal(check({ apiVersion: '2023-11-15', kind: 'Other' }).status, 400);
});

test('Cosmos DB account preflight checks provider regions and identity flags', () => {
  assert.equal(check({ type: type.toLowerCase(), location: 'badregion' }).body.error.code, 'LocationNotAvailableForResourceType');
  assert.equal(check({ location: 'West US 2' }).status, 200);
  assert.equal(check({ location: undefined }).status, 200);
  assert.equal(check({ identity: { type: 8 } }).body.error.code, 'CannotSetResourceIdentity');
  assert.equal(check({ identity: { type: 'Other' } }).body.error.code, 'InvalidTemplate');
  assert.equal(check({ identity: { type: 'UserAssigned, SystemAssigned' } }).status, 200);
});

test('Cosmos DB preflight enforces identity flags at Template level and defers runtime expressions', () => {
  const runtime = "[reference(resourceId('Microsoft.DocumentDB/databaseAccounts', 'source'), '2024-05-15', 'Full').identity.type]";
  assert.equal(check({ identity: { type: runtime } }).status, 200);
  assert.equal(check({ identity: { type: 8 } }, 'Template').body.error.code, 'CannotSetResourceIdentity');
  assert.equal(check({ identity: { type: 'Other' } }, 'Template').body.error.code, 'InvalidTemplate');
  assert.equal(check({ location: 'westus2!' }).body.error.code, 'InvalidResourceLocation');
});
