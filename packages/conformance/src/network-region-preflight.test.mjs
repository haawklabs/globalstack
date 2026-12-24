import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';
import { capturedProviderValidation } from '../../azure-control-plane/src/provider-validation.mjs';

function check(type, overrides = {}, validationLevel = 'Provider') {
  const resource = { type, apiVersion: '2024-05-01', name: 'edge', location: 'westus2', properties: {}, ...overrides };
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [resource] };
  return validateDeployment({ subscriptionId: '00000000-0000-0000-0000-000000000000',
    deploymentName: 'check', resourceGroupName: 'apps',
    body: { properties: { mode: 'Incremental', template, validationLevel } } });
}

for (const type of ['Microsoft.Network/privateEndpoints', 'Microsoft.Network/azureFirewalls']) {
  test(`${type} preflight validates the region and resource envelope`, () => {
    assert.equal(check(type, { location: 'West US 2' }).status, 200);
    assert.equal(check(type, { location: undefined }).status, 200);
    assert.equal(check(type.toLowerCase(), { location: 'global' }).body.error.code, 'LocationNotAvailableForResourceType');
    assert.equal(check(type, { location: 'bad!' }).body.error.code, 'InvalidResourceLocation');
    assert.equal(check(type, { name: 'edge.' }).body.error.code, 'InvalidResourceNameTrailingCharacters');
  });

  test(`${type} distinguishes invalid flags from unsupported identities`, () => {
    for (const level of ['Provider', 'Template']) {
      for (const value of ['SystemAssigned', 'UserAssigned', 'UserAssigned, SystemAssigned', 8]) {
        assert.equal(check(type, { identity: { type: value } }, level).body.error.code, 'CannotSetResourceIdentity');
      }
      assert.equal(check(type, { identity: { type: 'Other' } }, level).body.error.code, 'InvalidTemplate');
      assert.equal(check(type, { identity: { type: 'None' } }, level).status, 200);
    }
  });
}

test('private endpoint preflight defers connection checks to PUT and retains older validation paths', () => {
  const type = 'Microsoft.Network/privateEndpoints';
  const body = { location: 'westus2', properties: { privateLinkServiceConnections: [] } };
  assert.equal(check(type, body).status, 200);
  assert.equal(check(type, { ...body, apiVersion: '2023-09-01' }).status, 400);
  const result = capturedProviderValidation({ method: 'PUT', resourceType: type,
    providerRoute: { typePath: 'privateEndpoints/edge' }, body });
  assert.equal(result.body.error.code, 'MissingParameterOnPrivateEndpoint');
  assert.equal(check('Microsoft.Network/azureFirewalls', { apiVersion: '2023-09-01' }).status, 501);
});

test('private endpoint and firewall preflight accept deferred identity references and check ProviderNoRbac', () => {
  const runtime = "[reference(resourceId('Microsoft.Network/privateEndpoints', 'source'), '2024-05-01', 'Full').identity.type]";
  for (const type of ['Microsoft.Network/privateEndpoints', 'Microsoft.Network/azureFirewalls']) {
    assert.equal(check(type, { identity: { type: runtime } }).status, 200);
    assert.equal(check(type, { location: 'global' }, 'ProviderNoRbac').body.error.code, 'LocationNotAvailableForResourceType');
  }
});
