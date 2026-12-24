import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';

const vm = 'Microsoft.Compute/virtualMachines';
const scaleSet = 'Microsoft.Compute/virtualMachineScaleSets';

function check(type, zones, validationLevel = 'Provider', location = 'westus2') {
  const resource = { type, apiVersion: '2024-03-01', name: 'worker', properties: {}, location, zones };
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [resource] };
  const result = validateDeployment({ subscriptionId: '00000000-0000-0000-0000-000000000000',
    deploymentName: 'check', resourceGroupName: 'apps', body: { properties: { template, validationLevel, mode: 'Incremental' } } });
  if (result.status === 200) return 'Succeeded';
  assert.equal(result.status, 400);
  assert.equal(result.body.error.code, 'InvalidTemplateDeployment');
  return result.body.error.details[0].code;
}

test('compute validation rejects invalid zone values before checking cardinality', () => {
  for (const type of [vm, scaleSet]) {
    for (const zones of [['0'], ['4'], ['01'], ['bad'], ['1', '9']]) {
      assert.equal(check(type, zones), 'InvalidAvailabilityZone');
    }
    assert.equal(check(type, '1'), 'InvalidRequestContent');
    assert.equal(check(type.toLowerCase(), ['4'], 'ProviderNoRbac'), 'InvalidAvailabilityZone');
    assert.equal(check(type, ['9'], 'Template'), 'Succeeded');
    for (const zones of [null, [], [1], ['2'], ['3']]) assert.equal(check(type, zones), 'Succeeded');
  }
});

test('only a scale set may span multiple distinct availability zones', () => {
  assert.equal(check(vm, ['1', '2']), 'ResourceTypeNotSupportMultiZones');
  assert.equal(check(vm, ['2', '2']), 'ResourceTypeNotSupportMultiZones');
  assert.equal(check(scaleSet, ['2', '2']), 'DuplicateAvailabilityZones');
  assert.equal(check(scaleSet, ['1', '2', '3']), 'Succeeded');
});

test('zone availability follows the region catalog, including regions without zones', () => {
  for (const type of [vm, scaleSet]) {
    assert.equal(check(type, ['1'], 'Provider', 'westus'), 'LocationNotSupportAvailabilityZones');
    assert.equal(check(type, [], 'Provider', 'westus'), 'Succeeded');
    assert.equal(check(type, ['1'], 'Provider', 'East US'), 'Succeeded');
    assert.equal(check(type, ["[concat('0', '1')]"]), 'InvalidAvailabilityZone');
  }
  assert.equal(check(scaleSet, [1, '1']), 'DuplicateAvailabilityZones');
});

test('compute zone preflight defers runtime zone expressions', () => {
  const runtimeZones = "[reference(resourceId('Microsoft.Compute/virtualMachines', 'source'), '2024-03-01', 'Full').zones]";
  const runtimeZone = "[reference(resourceId('Microsoft.Compute/virtualMachineScaleSets', 'source'), '2024-03-01', 'Full').zone]";
  assert.equal(check(vm, runtimeZones), 'Succeeded');
  assert.equal(check(scaleSet, ['1', runtimeZone]), 'Succeeded');
  assert.equal(check(scaleSet, ['9', runtimeZone]), 'InvalidAvailabilityZone');
});
