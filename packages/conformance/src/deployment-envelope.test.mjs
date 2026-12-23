import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';

function validate(resource, validationLevel = 'Provider') {
  return validateDeployment({
    subscriptionId: '00000000-0000-0000-0000-000000000000',
    resourceGroupName: 'rg-validation',
    deploymentName: 'envelope',
    body: { properties: { mode: 'Incremental', validationLevel, template: {
      $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      contentVersion: '1.0.0.0',
      resources: [{ name: 'search-example', type: 'Microsoft.Search/searchServices',
        apiVersion: '2023-11-01', sku: { name: 'basic' }, location: 'westus2', properties: {}, ...resource }],
    } } },
  });
}

test('provider validation reports malformed locations before resource-specific checks', () => {
  for (const location of ['west-us', 'east_us', 'east.us', 'east/us']) {
    const result = validate({ location, name: 'Bad_Name' });
    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, 'InvalidResourceLocation');
  }
  assert.equal(validate({ location: 'West US 2' }).status, 200);
  assert.equal(validate({ location: 'east_us' }, 'Template').status, 200);
});

test('Search receives the shared tag check and retains the nested provider error', () => {
  for (const tags of [[], 42, 'invalid']) {
    const result = validate({ tags });
    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, 'InvalidTemplateDeployment');
    assert.equal(result.body.error.details[0].code, 'InvalidRequestContent');
  }
  assert.equal(validate({ tags: { stage: 'test' } }).status, 200);
});
