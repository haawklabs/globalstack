import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';
import { capturedProviderValidation } from '../../azure-control-plane/src/provider-validation.mjs';

for (const [type, apiVersion] of [
  ['Microsoft.ContainerRegistry/registries', '2023-07-01'],
  ['Microsoft.EventGrid/topics', '2022-06-15'],
  ['Microsoft.ApiManagement/service', '2024-05-01'],
]) {
  const resource = { type, apiVersion, name: 'invalid_name', location: 'westus2', properties: {} };
  function validate(overrides, validationLevel = 'Provider') {
    const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      contentVersion: '1.0.0.0', resources: [{ ...resource, ...overrides }] };
    return validateDeployment({ subscriptionId: '00000000-0000-0000-0000-000000000000', resourceGroupName: 'apps',
      deploymentName: 'test', body: { properties: { mode: 'Incremental', validationLevel, template } } });
  }

  test(type + ' preflight checks the region and dependency graph while PUT validates the resource', () => {
    const [providerNamespace, collection] = type.split('/');
    const providerRoute = { providerNamespace, typePath: collection + '/' + resource.name };
    assert.equal(capturedProviderValidation({ method: 'PUT', resourceType: type, body: resource, providerRoute }).status, 400);
    assert.equal(validate({}).status, 200);
    assert.equal(validate({ location: undefined }).status, 200);
    for (const level of ['Template', 'ProviderNoRbac', 'Provider']) {
      const unavailable = validate({ type: type.toLowerCase(), location: 'unknownregion' }, level);
      assert.equal(unavailable.body.error.code, 'LocationNotAvailableForResourceType');
      assert.equal(validate({ identity: { type: 8 } }, level).body.error.code, 'CannotSetResourceIdentity');
    }
    assert.equal(validate({ dependsOn: ['missing'] }).body.error.code, 'InvalidTemplate');
    assert.equal(validate({ identity: { type: 'Invalid' } }).body.error.code, 'InvalidTemplate');
    assert.equal(validate({ name: 'invalid.' }).body.error.code, 'InvalidResourceNameTrailingCharacters');
  });
}

test('region-only preflight accepts deferred identity references and rejects malformed locations', () => {
  const runtime = "[reference(resourceId('Microsoft.ContainerRegistry/registries', 'source'), '2023-07-01', 'Full').identity.type]";
  for (const [type, apiVersion] of [
    ['Microsoft.ContainerRegistry/registries', '2023-07-01'],
    ['Microsoft.EventGrid/topics', '2022-06-15'],
    ['Microsoft.ApiManagement/service', '2024-05-01'],
  ]) {
    const template = resource => ({ $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      contentVersion: '1.0.0.0', resources: [resource] });
    const run = overrides => validateDeployment({ subscriptionId: '00000000-0000-0000-0000-000000000000', resourceGroupName: 'apps',
      deploymentName: 'test', body: { properties: { mode: 'Incremental', validationLevel: 'Provider',
        template: template({ type, apiVersion, name: 'orders', location: 'westus2', properties: {}, ...overrides }) } } });
    assert.equal(run({ identity: { type: runtime } }).status, 200);
    assert.equal(run({ location: 'westus2!' }).body.error.code, 'InvalidResourceLocation');
  }
});
