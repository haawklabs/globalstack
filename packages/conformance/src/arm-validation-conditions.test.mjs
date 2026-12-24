import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';

function check(condition, { enabled = false, name = 'bad--name', dependency = name } = {}) {
  const service = {
    type: 'Microsoft.Search/searchServices', apiVersion: '2025-05-01', name, condition, location: 'westus2', sku: { name: 'basic' },
  };
  const consumer = {
    type: 'Microsoft.Network/networkSecurityGroups', apiVersion: '2023-09-01', name: 'network', location: 'westus2',
    dependsOn: [`[resourceId('Microsoft.Search/searchServices', '${dependency}')]`],
    properties: {},
  };
  const template = {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', parameters: { enabled: { type: 'bool' } }, resources: [consumer, service],
  };
  return validateDeployment({
    subscriptionId: '00000000-0000-0000-0000-000000000000', resourceGroupName: 'apps', deploymentName: 'check',
    body: { properties: { template, mode: 'Incremental', parameters: { enabled: { value: enabled } } } },
  });
}

test('disabled resources remain dependency targets without running provider checks', () => {
  for (const condition of [false, "[parameters('enabled')]", "[not(not(parameters('enabled')))]"]) {
    const result = check(condition);
    assert.equal(result.status, 200, JSON.stringify(result.body.error));
    const ids = result.body.properties.validatedResources.map(resource => resource.id);
    assert.equal(ids.length, 1);
    assert.match(ids[0], /networkSecurityGroups\/network$/);
    assert.equal(check(condition, { dependency: 'undeclared' }).body.error.code, 'InvalidTemplate');
  }
});

test('enabled resources still receive provider validation and nonboolean conditions fail', () => {
  for (const condition of [true, "[parameters('enabled')]"]) {
    const result = check(condition, { enabled: true });
    assert.equal(result.status, 400);
    assert.equal(result.body.error.details[0].code, 'InvalidServiceName');
    assert.equal(check(condition, { enabled: true, name: 'valid' }).body.properties.validatedResources.length, 2);
  }
  assert.equal(check('false').body.error.code, 'InvalidTemplate');
});

test('numeric and null conditions fail template validation', () => {
  for (const condition of [0, 1, null]) {
    assert.equal(check(condition).body.error.code, 'InvalidTemplate');
  }
});
